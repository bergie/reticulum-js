/**
 * @file router.js
 * @description LXMF Router for managing incoming and outgoing messages
 */

import {
  CORE_INSTANCE_TOKEN,
  ContextType,
  Destination,
  DestType,
  Identity,
  Link,
  LinkStatus,
  LogLevel,
  log,
  Packet,
  PacketReceipt,
  PacketType,
  ReceiptStatus,
  Resource,
  toHex,
  UnknownIdentityError,
  warnIfFragmented,
} from "@reticulum/core";
import { setStamper } from "@reticulum/core/src/utils/stamper.js";
import {
  buildAnnounceAppData,
  parseAnnounceAppData,
  parsePropagationNodeAppData,
} from "./announce_data.js";
import {
  ALL_MESSAGES,
  AUTOPEER_MAXDEPTH,
  DEFAULT_SYNC_STRATEGY,
  DELIVERY_LIMIT,
  MAX_PEERING_COST,
  MAX_PEERS,
  MESSAGE_GET_PATH,
  OFFER_REQUEST_PATH,
  PEER_MAX_UNREACHABLE_SECS,
  PROCESSED_PRUNE_INTERVAL_SECS,
  PROCESSED_TID_TTL_SECS,
  PROPAGATION_COST,
  RESOURCE_TRANSFER_TIMEOUT_MS,
  ROTATION_AR_MAX,
  ROTATION_HEADROOM_PCT,
  STAMP_SIZE,
} from "./constants.js";
import { Message } from "./message.js";
import { LXMPeer, PeerState } from "./peer.js";
import {
  packPropagationContainer,
  unpackPropagationContainer,
} from "./propagation.js";
import { PropagationNode } from "./propagation_node.js";
import { generateStamp, WORKBLOCK_EXPAND_ROUNDS_PN } from "./stamper.js";

/**
 * Upper bound (ms) for awaiting an outgoing Resource transfer to reach
 * COMPLETE. `Resource.advertise()` only sends the advertisement. The actual
 * data is pulled by the receiver via RESOURCE_REQ, so callers MUST await the
 * transfer before reporting success, otherwise the message is lost if the
 * link comes down (or the process exits) first. The JS Resource has no
 * sender-side watchdog yet, so this bounds the wait on a dead link.
 */
/**
 * Upper bound (ms) for establishing an outbound DIRECT delivery link before
 * falling back to opportunistic delivery. A reachable peer completes the
 * handshake in a couple of RTTs. This bounds the wait on an unreachable one so
 * `send()` does not stall indefinitely.
 */
const DIRECT_LINK_TIMEOUT_MS = 10_000;

/**
 * How long (ms) to wait for a path-response announce after requesting a path
 * before attempting a DIRECT link anyway (7 s, matching the Python
 * reference). A LINKREQUEST with no known path is broadcast and will not reach a
 * multi-hop peer, so when no path is known we request one and wait for the
 * announce before initiating, recovering a stale or expired path after a
 * restart.
 */
const PATH_REQUEST_WAIT_MS = 7_000;

/**
 * Upper bound on remembered message ids for inbound deduplication. Entries
 * are only ever inserted once (a repeat delivery is dropped, not re-inserted),
 * so insertion order is chronological order and the oldest entry is evicted
 * first. The Python reference persists its delivered-id set to disk and prunes
 * it in its jobs loop. We keep the cache in memory, and 4096 entries span
 * days of mesh traffic in one process while staying trivially small.
 */
const DELIVERED_MESSAGE_CACHE_MAX = 4096;

/**
 * Total cap on messages parked while their sender's identity is unknown,
 * across every link bucket plus the opportunistic bucket. Parking is meant
 * to span a handshake gap (LINKIDENTIFY or an announce), not to queue for an
 * absent sender. The cap bounds what a flood of unknown-sender traffic can
 * pin in memory, dropping the oldest parked messages first.
 */
export const MAX_PARKED_MESSAGES = 128;

/**
 * Handles LXMF routing and message processing.
 * @description LXMF Router for managing incoming and outgoing messages
 */
export class LXMRouter extends EventTarget {
  /**
   * Creates an LXMF router bound to the given identity and Reticulum instance.
   * @param {import("@reticulum/core").Identity} identity
   * @param {import("@reticulum/core").Reticulum} rnsCore - The Reticulum instance
   * @param {Object} [options]
   * @param {import("@reticulum/core/src/utils/stamper.js").StamperEngine} [options.stampEngine]
   *   Optional proof-of-work stamp engine to install process-wide (work doc
   *   #45). The engine swap is global: it replaces the WebCrypto default for
   *   every stamp operation in the process (message stamp generation, propagation
   *   blob validation, peering), which is what a busy propagation node or heavy
   *   sender wants. Platform packages ship ready-made engines (for example
   *   `nodeStamper` from `@reticulum/node`), and omitting the option keeps the
   *   browser-safe WebCrypto default.
   */
  constructor(identity, rnsCore, options = {}) {
    super();
    if (options.stampEngine) setStamper(options.stampEngine);
    this.identity = identity;
    this.rns = rnsCore;
    // Split-brain self-check (work doc #37): the core module copy we were
    // bundled with must be the one that created the provided Reticulum
    // instance, else the install tree holds two physical copies of
    // @reticulum/core. Not fatal (state travels through the instance), but
    // worth a loud warning at first boot.
    warnIfFragmented("LXMF", CORE_INSTANCE_TOKEN, rnsCore.coreInstanceToken);
    this.deliveryDest = null;
    /** @type {import("./propagation_node.js").PropagationNode|null} */
    this.propagationNode = null;
    /** @type {import("@reticulum/core").Destination|null} */
    this.propagationDest = null;
    // --- Client-side propagation (submit + sync) ---
    /** @type {Uint8Array|null} destination hash of the configured propagation node. */
    this.outboundPropagationNode = null;
    /** @type {import("@reticulum/core").Link|null} cached link to the node. */
    this.outboundPropagationLink = null;
    /** Client per-transfer download limit (KB) advertised in `/get` requests. */
    this.deliveryPerTransferLimit = DELIVERY_LIMIT;
    /**
     * Messages parked while their sender's identity is unknown, keyed by
     * hex(link_id) (or `"opportunistic"`) → bucket of parked wire buffers.
     * A link's bucket is dropped when the link closes (LINKIDENTIFY can
     * never arrive on a dead link), re-processed when the link identifies or
     * an announce lands, and the total is capped at
     * {@link MAX_PARKED_MESSAGES} so unknown-sender floods cannot pin
     * memory.
     * @type {Map<string, Array<{ wireData: Uint8Array, linkId: Uint8Array|null, sourceHash: Uint8Array }>>}
     */
    this.pendingMessages = new Map();
    this.pendingLinks = new Map();
    // Tracks outbound links (by hex link_id) we have already sent LINKIDENTIFY
    // on, so we identify once per link rather than on every message.
    this.identifiedLinks = new Set();
    // Tracks outbound links (by hex link_id) that already have the inbound
    // `data`/`resource` listeners attached, so a reused cached DIRECT link
    // isn't re-attached on every send (which would leak listeners and
    // dispatch each inbound message once per attached copy).
    this.attachedLinks = new Set();
    // --- Outbound DIRECT delivery links (the Python reference's direct
    // links), cached by recipient destination hash so repeated sends reuse one link. ---
    /** @type {Map<string, import("@reticulum/core").Link>} */
    this.directLinks = new Map();
    // Last display name / stamp cost we announced with (§4.3 app_data).
    this.displayName = null;
    this.stampCost = null;
    // Tracks transient_ids of ingested paper/propagated messages we have
    // already processed, so a repeated URI ingestion is ignored (matching
    // the Python reference's processed-transient-id tracking).
    /** @type {Map<string, number>} */
    this.processedTransientIds = new Map();
    /** Epoch seconds of the last lazy processed-id prune (0 = due immediately). */
    this._lastProcessedPrune = 0;
    /** True while a {@link syncPeers} pass is running, and overlapping passes skip. */
    this._peerSyncRunning = false;
    // Tracks message ids (§5.5) of messages already
    // delivered through the "message" event, so the same message arriving
    // over another path (link + opportunistic + a propagation sync, or a
    // sender retry) is dispatched exactly once (matching the Python
    // reference's delivered-message dedup).
    /** @type {Map<string, number>} */
    this.locallyDeliveredMessageIds = new Map();
    // --- Peer mesh (§5.8.4): peered propagation nodes keyed by dest hash. ---
    /** @type {Map<string, LXMPeer>} */
    this.peers = new Map();
    /**
     * Cap on peered propagation nodes (Python `LXMRouter.MAX_PEERS`, lxmd
     * default 20). Peering beyond the cap is refused, and {@link rotatePeers}
     * makes headroom by dropping the least-useful peers.
     * @type {number}
     */
    this.maxPeers = MAX_PEERS;
    /**
     * Peered node destination hashes protected from rotation and culling
     * (Python `static_peers`).
     * @type {Set<string>}
     */
    this.staticPeers = new Set();
    /**
     * Maximum announce hop count a node is auto-peered at (Python
     * `AUTOPEER_MAXDEPTH`).
     * @type {number}
     */
    this.autopeerMaxDepth = AUTOPEER_MAXDEPTH;
    // --- Autopeer (the Python reference's lxmd): auto-peer with discovered ---
    // propagation nodes whose advertised peering cost ≤ this threshold.
    /** @type {boolean} */
    this.autopeerEnabled = false;
    /** @type {number} max advertised peering cost to auto-peer at. */
    this.autopeerMaxPeeringCost = MAX_PEERING_COST;
  }

  /**
   * Initializes the router and registers the LXMF delivery destination.
   */
  async init() {
    log("ROUTER", "Initializing...");
    // Register the standard LXMF delivery destination.
    // Assumes Destination.IN was updated to accept the rnsCore as the 4th/5th parameter
    const deliveryDest = await Destination.IN(
      "lxmf.delivery",
      DestType.SINGLE,
      this.identity,
      this.rns,
    );
    log("ROUTER", `deliveryDest set: ${deliveryDest.name}`);
    this.deliveryDest = deliveryDest;

    // Bind it to the central routing table
    this.rns.transport.bindLocalDestination(deliveryDest);
    this.rns.registerDestination(deliveryDest);

    // §7.4: enable forward-secrecy ratchets so the delivery destination
    // advertises a ratchet in its announces and can decrypt messages that
    // peers encrypt to it. Without this, ratchet-enforcing Python peers drop
    // our outbound messages and we gain no forward secrecy.
    await deliveryDest.enableRatchets();

    this._setupListeners();

    this.dispatchEvent(
      new CustomEvent("ready", { detail: { destination: deliveryDest } }),
    );
    log("ROUTER", "init complete.");
  }

  /**
   * Announces the `lxmf.delivery` destination with the given display name.
   *
   * Builds the §4.3 msgpack `app_data` (`[name(bin8), stamp_cost, [SF_COMPRESSION]]`)
   * and attaches it to the identity so `Destination.announce` signs it as part
   * of the announce body.
   *
   * @param {string} displayName - Human-readable node name shown to peers.
   * @param {number|null} [stampCost=null] - Active stamp cost (1-254), or null
   *   to advertise stamping as disabled.
   * @returns {Promise<void>}
   */
  async announce(displayName, stampCost = null) {
    if (!this.deliveryDest) {
      throw new Error("Router not initialized; call init() first.");
    }
    this.displayName = displayName;
    this.stampCost = stampCost;
    // Slice so the identity owns an ArrayBuffer-backed copy (the §4.3 blob is
    // signed verbatim by Destination.announce, so the bytes must not alias a
    // larger transient buffer).
    this.identity.appData = buildAnnounceAppData(
      displayName,
      stampCost,
    ).slice();
    await this.deliveryDest.announce();
  }

  /**
   * Starts periodic re-announcement of the `lxmf.delivery` destination
   * (PROTOCOL-SPEC.md §9.7) so cached mesh paths stay fresh and peers can
   * reach you after transit-relay TTLs lapse.
   *
   * Sets the announce `app_data` from `displayName`/`stampCost` (so every
   * periodic announce advertises the same name), then delegates to
   * {@link Destination.startAnnouncing} on the delivery destination, which
   * fires the first announce immediately and repeats every `intervalMs`.
   *
   * This replaces the one-shot {@link announce} for the common "announce and
   * keep announcing" case. Call {@link stopAnnouncing} to halt the loop.
   *
   * @param {string} displayName - Human-readable node name shown to peers.
   * @param {Object} [options]
   * @param {number|null} [options.stampCost=null] - Active stamp cost (1-254),
   *   or null to advertise stamping as disabled.
   * @param {number} [options.intervalMs] - Override the default cadence
   *   (clamped to the §9.7 60 s floor).
   * @returns {Promise<void>}
   */
  async startAnnouncing(displayName, options = {}) {
    if (!this.deliveryDest) {
      throw new Error("Router not initialized; call init() first.");
    }
    const { stampCost = null, intervalMs } = options;
    this.displayName = displayName;
    this.stampCost = stampCost;
    this.identity.appData = buildAnnounceAppData(
      displayName,
      stampCost,
    ).slice();
    this.deliveryDest.startAnnouncing({ intervalMs });
  }

  /**
   * Stops the periodic delivery-destination re-announce loop started by
   * {@link startAnnouncing}. Safe to call when not running (no-op).
   */
  stopAnnouncing() {
    this.deliveryDest?.stopAnnouncing();
  }

  /**
   * Enables autopeering (matching the Python reference's lxmd autopeer): when
   * a `lxmf.propagation`
   * announce is heard whose advertised peering cost is ≤ `maxPeeringCost`, a
   * peering relationship is established automatically. Requires
   * {@link enablePropagation} (this node must itself be a propagation node to
   * peer).
   *
   * @param {number} [maxPeeringCost] Max advertised peering cost to auto-peer
   *   at (default {@link MAX_PEERING_COST}).
   * @param {object} [options]
   * @param {number} [options.maxPeers] Override the peer-table cap (default
   *   {@link MAX_PEERS}).
   * @param {number} [options.autopeerMaxDepth] Max announce hop count to
   *   auto-peer at (default {@link AUTOPEER_MAXDEPTH}).
   * @param {Uint8Array[]} [options.staticPeers] Peered destination hashes
   *   protected from rotation and culling (Python `static_peers`).
   */
  enableAutopeer(maxPeeringCost = MAX_PEERING_COST, options = {}) {
    this.autopeerEnabled = true;
    this.autopeerMaxPeeringCost = maxPeeringCost;
    if (options.maxPeers != null) this.maxPeers = options.maxPeers;
    if (options.autopeerMaxDepth != null) {
      this.autopeerMaxDepth = options.autopeerMaxDepth;
    }
    for (const hash of options.staticPeers ?? []) {
      this.staticPeers.add(toHex(hash));
    }
  }

  /**
   * Enables the propagation-node role (§5.3): creates the `lxmf.propagation`
   * destination, registers the `/get` message-download handler, and ingests
   * submitted messages received via link Resources.
   *
   * The node stores propagated messages addressed to *other* identities and
   * serves them to clients over `/get`, and messages addressed to this router's
   * own delivery identity are locally delivered (decrypted + dispatched as a
   * `message` event). Returns the {@link PropagationNode} for direct access
   * (for example inspecting {@link PropagationNode.store}).
   *
   * Call {@link announcePropagationNode} afterwards to broadcast the node.
   *
   * @param {import("./propagation_node.js").PropagationNodeOptions} [options]
   * @returns {Promise<PropagationNode>}
   */
  async enablePropagation(options = {}) {
    if (this.propagationNode) return this.propagationNode;

    const propDest = await Destination.IN(
      "lxmf.propagation",
      DestType.SINGLE,
      this.identity,
      this.rns,
    );
    this.propagationDest = propDest;
    this.rns.transport.bindLocalDestination(propDest);
    this.rns.registerDestination(propDest);

    const deliveryHash = this.deliveryDest?.destinationHash ?? null;
    const node = new PropagationNode({
      ...options,
      getLocalIdentityHash: () => this.identity.identityHash,
      getDeliveryDestination: (hash) => {
        if (!deliveryHash) return null;
        return toHex(hash) === toHex(deliveryHash)
          ? /** @type {any} */ (this.deliveryDest)
          : null;
      },
      onLocalDelivery: (msg) => {
        // Locally-delivered propagated messages are dispatched through the
        // same `message` event as direct ones (SOURCE_UNKNOWN semantics: the
        // sender identity may not be known, so the signature is not verified
        // here, mirroring Python lxmf_delivery).
        this._dispatchMessage(/** @type {any} */ (msg), null);
      },
      // Peer-mesh distribution for every ingest path (link Resources,
      // in-process embedded-node submits, paper ingestion).
      onStored: (storedIds) => this._distributeStored(storedIds),
    });
    this.propagationNode = node;

    // Per-destination app_data: advertise this node's limits/costs.
    propDest.appData = node.buildAnnounceAppData().slice();

    // §5.3: serve stored messages to clients over /get.
    await propDest.registerRequestHandler(MESSAGE_GET_PATH, {
      responseGenerator: node.getRequestHandler(),
    });
    // §5.8.4: accept sync offers from peered propagation nodes.
    await propDest.registerRequestHandler(OFFER_REQUEST_PATH, {
      responseGenerator: node.getOfferRequestHandler(),
    });

    // Accept links and ingest submitted propagation containers (Resources).
    /** @type {any} */ (propDest).addEventListener(
      "link_request",
      async (/** @type {any} */ event) => {
        try {
          const link = await /** @type {any} */ (propDest).acceptLink(
            event.detail.packet,
            event.detail.receivingInterface ?? null,
          );
          if (!link) return; // malformed request, already dropped
          link.bz2 = this.rns.compressionProvider || undefined;
          // LXMRouter.propagation_resource_advertised: refuse an inbound
          // propagation Resource whose data exceeds the per-sync limit we
          // announce (KB of 1000 B). The cap applies at advertisement time, so
          // an oversized transfer never starts. Also bounds client submissions
          // on the same destination, as in the reference.
          link.maxResourceSize = node.perSyncLimitKb * 1000;
          // Sync transfers born of an accepted `/offer` are counted against
          // the node's inbound-sync admission cap (Python
          // `propagation_resources_transferring`): the offer handler flags
          // the link when it answers with a wanted-list, and only flagged
          // links count here — one-off client submits ride the same
          // destination uncounted, like the reference.
          link.addEventListener("resource", (/** @type {any} */ resEvent) => {
            const resource = /** @type {any} */ (resEvent).detail.resource;
            const isSyncTransfer =
              /** @type {any} */ (link)._rfedInboundSync === true;
            const syncKey = isSyncTransfer
              ? toHex(/** @type {Uint8Array} */ (resource.hash))
              : null;
            if (syncKey) node.beginInboundSync(syncKey);
            const fail = async (/** @type {Error} */ err) => {
              log(
                "LXMF",
                `Propagation resource transfer failed: ${err}`,
                LogLevel.ERROR,
              );
            };
            resource
              .whenComplete()
              .then(async () => {
                const container = unpackPropagationContainer(
                  /** @type {Uint8Array} */ (resource.data),
                );
                if (container) {
                  const res = await node.ingestBlobs(container.messages, {
                    // Offer-born transfers are mirrored copies (subject to
                    // the ingest filter); unprompted client submits are
                    // origin custody — always kept.
                    origin:
                      /** @type {any} */ (link)._rfedInboundSync === true
                        ? "peer-sync"
                        : "submission",
                  });
                  log(
                    "LXMF",
                    `Propagation submit ingested: ${res.stored} stored, ${res.delivered} delivered, ${res.rejected} rejected`,
                    LogLevel.DEBUG,
                  );
                  // Python `lxmf_propagation`: a peer batch containing
                  // invalid stamps tears the transfer down and throttles the
                  // peer for PN_STAMP_THROTTLE.
                  if (
                    res.rejected > 0 &&
                    syncKey &&
                    link.remoteIdentity?.identityHash
                  ) {
                    // Key the throttle by the peer's derived propagation
                    // destination hash (Python's remote_hash).
                    const peerDest = await Destination.OUT(
                      "lxmf.propagation",
                      DestType.SINGLE,
                      link.remoteIdentity,
                      null,
                    );
                    node.throttlePeer(
                      toHex(
                        /** @type {Uint8Array} */ (peerDest.destinationHash),
                      ),
                    );
                    await link.teardown();
                  }
                  // Peer distribution happens via the node's onStored hook.
                }
              })
              .catch(fail)
              .finally(() => {
                if (syncKey) node.endInboundSync(syncKey);
              });
          });
        } catch (e) {
          log(
            "LXMF",
            `Failed to accept propagation link: ${e}`,
            LogLevel.ERROR,
          );
        }
      },
    );

    return node;
  }

  /**
   * Announces the `lxmf.propagation` destination, advertising this node to the
   * network. Requires {@link enablePropagation} first.
   * @returns {Promise<void>}
   */
  async announcePropagationNode() {
    if (!this.propagationDest) {
      throw new Error(
        "Propagation not enabled; call enablePropagation() first.",
      );
    }
    await this.propagationDest.announce();
  }

  // ----------------------------------------------------------------
  // Peer mesh (§5.8.4): peered propagation nodes
  // ----------------------------------------------------------------

  /**
   * Establishes (or updates) a peering relationship with another propagation
   * node (`LXMRouter.peer`). The peer's advertised limits and costs are read
   * from its app_data, and messages this node stores are then offered to it on the
   * next {@link syncPeers}.
   *
   * @param {Uint8Array} destinationHash Peer's `lxmf.propagation` hash.
   * @param {Object} config
   * @param {number} config.stampCost Peer's propagation stamp cost.
   * @param {number} config.stampCostFlexibility Peer's stamp cost flexibility.
   * @param {number} config.peeringCost Peer's peering cost (≤ MAX_PEERING_COST).
   * @param {number|null} [config.perTransferLimitKb] Per-message transfer limit.
   * @param {number|null} [config.perSyncLimitKb] Per-sync cumulative limit.
   * @param {Map<number, Uint8Array>|null} [config.metadata] Node metadata map.
   * @returns {LXMPeer|null} the peer, or null if peering was rejected.
   */
  peer(destinationHash, config) {
    if (config.peeringCost > MAX_PEERING_COST) {
      log(
        "LXMF",
        `Not peering with ${toHex(destinationHash)}: peering cost ${config.peeringCost} > max ${MAX_PEERING_COST}`,
        LogLevel.NOTICE,
      );
      this.unpeer(destinationHash);
      return null;
    }
    const key = toHex(destinationHash);
    /** @type {LXMPeer} */
    let peer;
    let isNewPeer = false;
    if (this.peers.has(key)) {
      peer = /** @type {LXMPeer} */ (this.peers.get(key));
    } else {
      if (this.peers.size >= this.maxPeers) {
        log(
          "LXMF",
          `Max peers reached (${this.maxPeers}), not peering with ${key} — run rotatePeers() to make headroom`,
          LogLevel.DEBUG,
        );
        return null;
      }
      peer = new LXMPeer(this, destinationHash.slice(), DEFAULT_SYNC_STRATEGY);
      this.peers.set(key, peer);
      isNewPeer = true;
    }
    peer.alive = true;
    peer.lastHeard = Date.now() / 1000;
    peer.propagationStampCost = config.stampCost;
    peer.propagationStampCostFlexibility = config.stampCostFlexibility;
    peer.peeringCost = config.peeringCost;
    peer.propagationTransferLimit = config.perTransferLimitKb ?? null;
    peer.propagationSyncLimit =
      config.perSyncLimitKb ?? config.perTransferLimitKb ?? null;
    peer.metadata = config.metadata ?? null;
    // Invalidate any stale peering key so a cost change regenerates it.
    if (!peer.peeringKeyReady()) peer.peeringKey = null;
    // Retroactive catch-up for newly established peerings: make sure the peer
    // is offered our entire stored backlog, including messages stored before
    // this peering existed (e.g. a restart, or messages ingested via an
    // embedded-node path before any peer was known). Over-offering is safe:
    // the peer filters what it wants in the /offer response, and messages it
    // already holds are marked handled again.
    if (isNewPeer) {
      const store = this.propagationNode?.store;
      if (store) {
        const count = store.markAllUnhandledForPeer(destinationHash);
        if (count > 0) {
          log(
            "LXMF",
            `Queued ${count} stored message(s) for distribution to new peer ${toHex(destinationHash)}`,
            LogLevel.DEBUG,
          );
        }
      }
    }
    log("LXMF", `Peered with ${toHex(destinationHash)}`, LogLevel.NOTICE);
    return peer;
  }

  /**
   * Breaks a peering relationship (`LXMRouter.unpeer`).
   * @param {Uint8Array} destinationHash
   */
  unpeer(destinationHash) {
    const removed = this.peers.delete(toHex(destinationHash));
    if (removed)
      log(
        "LXMF",
        `Broke peering with ${toHex(destinationHash)}`,
        LogLevel.NOTICE,
      );
  }

  /**
   * Runs one outbound sync pass against every peered node. Resolves when all
   * peers have completed (or postponed) their sync.
   *
   * Overlapping passes skip: drivers call this on an interval, and a pass can
   * legitimately outlive one interval (a slow transfer, a backlog of peers).
   * Running two passes concurrently would sync the same peer over two links
   * at once. The second pass is a no-op instead.
   * @returns {Promise<void>}
   */
  async syncPeers() {
    if (this._peerSyncRunning) return;
    this._peerSyncRunning = true;
    try {
      // Unreachable culling (Python sync_peers): a peer not heard from in
      // PEER_MAX_UNREACHABLE_SECS is broken off, unless it is a static peer.
      const nowSecs = Date.now() / 1000;
      for (const [key, peer] of [...this.peers]) {
        if (
          !this.staticPeers.has(key) &&
          nowSecs > peer.lastHeard + PEER_MAX_UNREACHABLE_SECS
        ) {
          log(
            "LXMF",
            `Unpeering unreachable peer ${key} (not heard for ${Math.round((nowSecs - peer.lastHeard) / 3600)}h)`,
            LogLevel.INFO,
          );
          this.unpeer(/** @type {Uint8Array} */ (peer.destinationHash));
        }
      }
      // Peer rotation (Python's job-loop rotate_peers): keep headroom under
      // the peer cap by dropping the least-useful peers.
      this.rotatePeers();
      for (const peer of this.peers.values()) {
        try {
          await peer.sync();
        } catch (err) {
          log(
            "LXMF",
            `Sync with peer ${peer.id} failed: ${err}`,
            LogLevel.ERROR,
          );
        }
      }
    } finally {
      this._peerSyncRunning = false;
    }
  }

  /**
   * Peer rotation (Python `LXMRouter.rotate_peers`): when the peer table is
   * at or over {@link maxPeers}, drop just enough of the least-useful peers
   * to restore {@link ROTATION_HEADROOM_PCT} headroom. Candidates are
   * non-static, IDLE peers: unreachable ones first, then peers that have
   * been offered messages but accepted none at a rate below
   * {@link ROTATION_AR_MAX}. Peers with nothing offered yet are spared, as
   * are static peers and peers still mid-sync.
   * @returns {number} count of peers dropped.
   */
  rotatePeers() {
    try {
      if (this.peers.size <= this.maxPeers) return 0;
      const headroom = Math.max(
        1,
        Math.floor((this.maxPeers * ROTATION_HEADROOM_PCT) / 100),
      );
      const requiredDrops = this.peers.size - (this.maxPeers - headroom);
      if (this.peers.size - requiredDrops <= 1) return 0;

      /** @type {LXMPeer[]} */
      const unresponsive = [];
      /** @type {LXMPeer[]} */
      const waiting = [];
      for (const [key, peer] of this.peers) {
        if (this.staticPeers.has(key)) continue;
        if (peer.state !== PeerState.IDLE) continue;
        if (!peer.alive) {
          unresponsive.push(peer);
        } else if (peer.offered > 0) {
          waiting.push(peer);
        }
        // Peers never offered anything are spared (Python's rule).
      }

      const dropPool =
        unresponsive.length > 0 ? [...unresponsive, ...waiting] : waiting;
      if (dropPool.length === 0) return 0;

      // Lowest acceptance rate first (Python's ordering).
      const sorted = dropPool
        .map((peer) => ({
          peer,
          acceptanceRate: peer.offered === 0 ? 0 : peer.outgoing / peer.offered,
        }))
        .sort((a, b) => a.acceptanceRate - b.acceptanceRate);

      let dropped = 0;
      for (const { peer, acceptanceRate } of sorted) {
        if (dropped >= requiredDrops) break;
        if (acceptanceRate >= ROTATION_AR_MAX) break;
        log(
          "LXMF",
          `Rotating out peer ${peer.id} (acceptance rate ${(acceptanceRate * 100).toFixed(1)}%, ${peer.outgoing}/${peer.offered})`,
          LogLevel.DEBUG,
        );
        this.unpeer(peer.destinationHash);
        dropped++;
      }
      return dropped;
    } catch (/** @type {any} */ e) {
      log("LXMF", `Peer rotation failed: ${e}`, LogLevel.ERROR);
      return 0;
    }
  }

  /**
   * Marks newly-stored messages as unhandled for every peered node so they will
   * be offered on the next {@link syncPeers} (`flush_peer_distribution_queue`).
   * @param {Uint8Array[]} storedIds
   * @private
   */
  _distributeStored(storedIds) {
    const store = this.propagationNode?.store;
    if (!store || storedIds.length === 0 || this.peers.size === 0) return;
    for (const tid of storedIds) {
      for (const peer of this.peers.values()) {
        store.markUnhandledForPeer(tid, peer.destinationHash);
      }
    }
  }

  // ----------------------------------------------------------------
  // Client-side propagation: submit (PROPAGATED) + sync (download)
  // ----------------------------------------------------------------

  /**
   * Sets the propagation node to submit messages to and sync from, by its
   * `lxmf.propagation` destination hash. The node's identity/app_data must be
   * learned from an announce before submit/sync can run.
   *
   * @param {Uint8Array} destinationHash
   */
  setOutboundPropagationNode(destinationHash) {
    this.outboundPropagationNode = destinationHash;
    this.outboundPropagationLink = null; // force a fresh link to the new node
  }

  /**
   * Establishes (and caches) a Link to the configured propagation node's
   * `lxmf.propagation` destination, waiting until it is ACTIVE.
   * @returns {Promise<import("@reticulum/core").Link>}
   * @private
   */
  async _ensurePropagationLink() {
    if (!this.outboundPropagationNode) {
      throw new Error("No outbound propagation node configured.");
    }
    const cached = this.outboundPropagationLink;
    if (cached && cached.status === 2 /* LinkStatus.ACTIVE */) {
      return cached;
    }
    const nodeIdentity = await this.rns.transport.recallIdentity(
      this.outboundPropagationNode,
    );
    if (!nodeIdentity) {
      throw new Error(
        `Propagation node identity unknown for ${toHex(
          this.outboundPropagationNode,
        )}; wait for its announce.`,
      );
    }
    const nodeDest = await Destination.OUT(
      "lxmf.propagation",
      DestType.SINGLE,
      nodeIdentity,
      this.rns,
    );
    const link = await nodeDest.createLink();
    await link.whenActive();
    // Inject the compression provider so compressed inbound Resources on this
    // link (sync responses, acks) can be assembled (§10.2). The Python
    // reference compresses Resource transfers by default. Harmless when absent.
    link.bz2 = this.rns.compressionProvider || undefined;
    this.outboundPropagationLink = link;
    return link;
  }

  /**
   * Submits a message to the configured propagation node for store-and-forward
   * delivery (LXMF.md §5.8 / LXMessage PROPAGATED).
   *
   * Packs the message into propagation form (`dest_hash ‖ E(src‖sig‖payload)`,
   * §5.3), appends a propagation stamp meeting the node's advertised cost, and
   * sends the `msgpack([time, [lxmf_data]])` container to the node as a Link
   * Resource. The node stores it until the recipient syncs.
   *
   * @param {Message} message
   * @param {import("@reticulum/core").Identity} senderIdentity
   * @param {{stampCost?: number}} [options] Override the stamp cost (defaults
   *   to the node's advertised cost, then {@link PROPAGATION_COST}).
   * @returns {Promise<{transientId: Uint8Array, stampCost: number}>}
   */
  async submitToPropagationNode(message, senderIdentity, options = {}) {
    if (!this.outboundPropagationNode) {
      throw new Error("No outbound propagation node configured.");
    }

    // Resolve the stamp cost: explicit option > node's advertised cost > default.
    let stampCost = options.stampCost;
    if (stampCost == null) {
      const nodeIdentity = await this.rns.transport.recallIdentity(
        this.outboundPropagationNode,
      );
      const pn = nodeIdentity
        ? parsePropagationNodeAppData(nodeIdentity.appData)
        : null;
      stampCost = pn?.stampCost ?? PROPAGATION_COST;
    }

    const { container, transientId } = await this._packForPropagationSubmit(
      message,
      senderIdentity,
      stampCost,
    );

    const link = await this._ensurePropagationLink();
    if (!link.bz2)
      link.bz2 = /** @type {any} */ (this.rns.compressionProvider) || undefined;
    const resource = new Resource({
      data: container,
      link,
      bz2: link.bz2,
    });
    await resource.advertise();
    // advertise() only sends the advertisement; the node pulls the actual
    // lxmf_data afterwards via RESOURCE_REQ. Wait for the transfer to reach
    // COMPLETE before reporting success — otherwise the message is never
    // stored if the link (or the process) goes away first.
    try {
      await this._awaitOutgoingResource(resource, link);
    } catch (err) {
      // The node refused the Resource (e.g. over its announced per-sync
      // limit), the link died, or the transfer timed out. Drop the cached
      // link so the next submit opens a fresh one.
      this.outboundPropagationLink = null;
      link.teardown();
      throw err;
    }

    return { transientId, stampCost };
  }

  /**
   * Awaits an outgoing Resource transfer reaching COMPLETE.
   *
   * `Resource.advertise()` only emits the RESOURCE_ADV, and the receiver then
   * drives the transfer by sending RESOURCE_REQ, and the sender validates a
   * final RESOURCE_PRF. A caller that returns straight after `advertise()`
   * (as propagation submit and large DIRECT delivery previously did) reports
   * success before any message bytes have crossed the wire, so the message is
   * silently lost when the link is torn down or the process exits before the
   * receiver pulls the parts.
   *
   * Resolves once the transfer is COMPLETE. Rejects if the Resource fails, if
   * the carrier Link closes first, or if the wait exceeds
   * {@link RESOURCE_TRANSFER_TIMEOUT_MS} (the JS Resource has no sender-side
   * watchdog yet, so this bounds the wait on a dead link).
   *
   * @param {Resource} resource
   * @param {import("@reticulum/core").Link} link
   * @returns {Promise<void>}
   * @private
   */
  async _awaitOutgoingResource(resource, link) {
    let cleanup = () => {};
    const completion = resource.whenComplete();
    const guard = new Promise((_, reject) => {
      const onStatus = (/** @type {any} */ ev) => {
        if (
          ev.detail.status === LinkStatus.CLOSED &&
          resource.status !== /* ResourceStatus.COMPLETE */ 6
        ) {
          reject(new Error("Link closed before the LXMF transfer completed"));
        }
      };
      const timer = setTimeout(() => {
        reject(new Error("LXMF transfer timed out waiting for completion"));
      }, RESOURCE_TRANSFER_TIMEOUT_MS);
      cleanup = () => {
        clearTimeout(timer);
        link.removeEventListener("statuschange", onStatus);
      };
      link.addEventListener("statuschange", onStatus);
    });
    try {
      await Promise.race([completion.then(() => {}), guard]);
    } finally {
      cleanup();
    }
  }

  /**
   * Packs a message into the propagation submit container
   * (`msgpack([time, [lxmf_data || stamp]])`) for a given stamp cost, without
   * touching the transport. Factored out of {@link submitToPropagationNode}
   * so the wire format is unit-testable.
   *
   * @param {Message} message
   * @param {import("@reticulum/core").Identity} senderIdentity
   * @param {number} stampCost
   * @returns {Promise<{container: Uint8Array, transientId: Uint8Array, stampCost: number}>}
   * @private
   */
  async _packForPropagationSubmit(message, senderIdentity, stampCost) {
    let recipientIdentity = await this.rns.transport.recallIdentity(
      message.destinationHash,
    );
    if (
      !recipientIdentity &&
      typeof this.rns.transport.recallOrSolicitIdentity === "function"
    ) {
      try {
        recipientIdentity = await this.rns.transport.recallOrSolicitIdentity(
          message.destinationHash,
          30_000,
        );
      } catch {
        // Will throw below
      }
    }
    if (!recipientIdentity) {
      throw new UnknownIdentityError(message.destinationHash);
    }
    const recipientOut = await Destination.OUT(
      "lxmf.delivery",
      DestType.SINGLE,
      recipientIdentity,
      this.rns,
    );

    const { lxmfData, transientId } = await message.toPropagationData(
      senderIdentity,
      recipientOut,
    );

    // Append the propagation stamp (always 32 bytes; the node strips it and
    // validates it against transient_id). Cost 0 accepts any stamp.
    let stamp;
    if (stampCost > 0) {
      const generated = await generateStamp(
        transientId,
        stampCost,
        WORKBLOCK_EXPAND_ROUNDS_PN,
      );
      // Null only on abort via a signal, which this path never passes.
      if (!generated) throw new Error("Propagation stamp generation aborted");
      [stamp] = generated;
    } else {
      stamp = new Uint8Array(STAMP_SIZE);
    }
    const stamped = new Uint8Array(lxmfData.length + stamp.length);
    stamped.set(lxmfData, 0);
    stamped.set(stamp, lxmfData.length);

    return {
      container: packPropagationContainer([stamped]),
      transientId,
      stampCost,
    };
  }

  /**
   * Whether a message with this message id has already been delivered to
   * local handlers, no matter which path it arrived on (matching the Python
   * reference, keyed by message hash).
   * @param {Uint8Array} messageId - SHA-256 of the signed part (§5.5).
   * @returns {boolean}
   */
  hasMessage(messageId) {
    return this.locallyDeliveredMessageIds.has(toHex(messageId));
  }

  /**
   * Records a message id as locally delivered (matching the Python
   * reference), evicting
   * the oldest entries past {@link DELIVERED_MESSAGE_CACHE_MAX}.
   * @param {string} messageIdHex
   * @private
   */
  _rememberDelivered(messageIdHex) {
    this.locallyDeliveredMessageIds.set(messageIdHex, Date.now() / 1000);
    while (this.locallyDeliveredMessageIds.size > DELIVERED_MESSAGE_CACHE_MAX) {
      const oldest = this.locallyDeliveredMessageIds.keys().next().value;
      if (oldest === undefined) break;
      this.locallyDeliveredMessageIds.delete(oldest);
    }
  }

  /**
   * Records a transient id as locally processed (sync dedup, matching the
   * Python reference's locally_processed_transient_ids), lazily pruning
   * expired entries so the map stays bounded on long-running nodes even when
   * no driver calls {@link tickMaintenance}.
   * @param {string} tidHex
   * @private
   */
  _rememberProcessedTransientId(tidHex) {
    const now = Date.now() / 1000;
    if (now - this._lastProcessedPrune >= PROCESSED_PRUNE_INTERVAL_SECS) {
      this._pruneProcessedTransientIds(now);
    }
    this.processedTransientIds.set(tidHex, now);
  }

  /**
   * Drops processed-transient-id entries older than
   * {@link PROCESSED_TID_TTL_SECS} (the Python reference's
   * `MESSAGE_EXPIRY * 6` cleanup). Entries past the TTL can no longer
   * collide with a live message. Without the sweep the dedup map grows
   * without bound over a node's lifetime.
   * @param {number} [now] Epoch seconds, and it defaults to now.
   * @returns {number} count of pruned entries.
   * @private
   */
  _pruneProcessedTransientIds(now = Date.now() / 1000) {
    this._lastProcessedPrune = now;
    let pruned = 0;
    for (const [tidHex, timestamp] of this.processedTransientIds) {
      if (now > timestamp + PROCESSED_TID_TTL_SECS) {
        this.processedTransientIds.delete(tidHex);
        pruned++;
      }
    }
    return pruned;
  }

  /**
   * Periodic router maintenance (the Python reference's jobs-loop cleanup):
   * prunes aged entries from the processed-transient-id dedup map. A runner
   * calls this on its maintenance interval, and the insert path also prunes
   * lazily, so calling this is an optimization, not a requirement.
   * @returns {{ processed: number }} count of pruned processed-id entries.
   */
  tickMaintenance() {
    return { processed: this._pruneProcessedTransientIds() };
  }

  /**
   * Downloads messages addressed to `identity` from the configured propagation
   * node (LXMRouter.request_messages_from_propagation_node).
   *
   * Drives the `/get` exchange: list available `transient_id`s, request those
   * not already held, decrypt + dispatch each, then ack so the node purges
   * them. Resolves with counts of received / duplicate messages.
   *
   * @param {import("@reticulum/core").Identity} identity The recipient
   *   identity to identify as (so the node serves our messages).
   * @param {number} [maxMessages=ALL_MESSAGES] Cap on messages fetched.
   * @returns {Promise<{received: number, duplicates: number}>}
   */
  async syncFromPropagationNode(identity, maxMessages = ALL_MESSAGES) {
    if (!this.outboundPropagationNode) {
      throw new Error("No outbound propagation node configured.");
    }

    const link = await this._ensurePropagationLink();
    // The node serves messages for the identified recipient only.
    await link.identify(identity);

    // Phase 1: list available transient_ids.
    const list = await link.request(MESSAGE_GET_PATH, [null, null]);
    this._throwOnPeerError(list);
    if (!Array.isArray(list)) {
      throw new Error("Invalid message list from propagation node");
    }

    // Phase 2: split into wants (fetch) and haves (tell the node to purge).
    const wants = [];
    const haves = [];
    for (const tid of list) {
      if (this.processedTransientIds.has(toHex(tid))) {
        haves.push(tid);
      } else if (maxMessages === ALL_MESSAGES || wants.length < maxMessages) {
        wants.push(tid);
      }
    }
    if (wants.length === 0 && haves.length === 0) {
      return { received: 0, duplicates: 0 };
    }

    const messages = await link.request(MESSAGE_GET_PATH, [
      wants,
      haves,
      this.deliveryPerTransferLimit,
    ]);
    this._throwOnPeerError(messages);
    if (!Array.isArray(messages)) {
      throw new Error("Invalid message data from propagation node");
    }

    // Phase 3: decrypt + deliver each received lxmf_data.
    const receivedIds = [];
    let received = 0;
    for (const lxmfData of messages) {
      const tid = await Message.transientIdFromPropagationData(lxmfData);
      const tidHex = toHex(tid);
      if (this.processedTransientIds.has(tidHex)) continue;
      // Dispatch — or drop as an already-delivered duplicate (a copy of a
      // message we already received over a link / opportunistically; the
      // Python reference's has-message check). Either way the transient id is
      // now processed and the copy acked to the node so it is purged: the
      // Python reference acks every fetched message, duplicates
      // included, and records locally_processed before attempting delivery.
      const dispatched = await this._ingestPropagationData(lxmfData);
      this._rememberProcessedTransientId(tidHex);
      receivedIds.push(tid);
      if (dispatched) {
        received++;
      }
    }

    // Phase 4: ack so the node purges the messages we received.
    if (receivedIds.length > 0) {
      await link.request(MESSAGE_GET_PATH, [null, receivedIds]);
    }

    return { received, duplicates: messages.length - received };
  }

  /**
   * Decrypts a synced `lxmf_data` (base form, stamp already stripped by the
   * node) addressed to this router's delivery destination and dispatches it as
   * a `message` event. Returns false if it is not for us, undecryptable, or a
   * duplicate of a message already delivered over another path.
   *
   * @param {Uint8Array} lxmfData
   * @returns {Promise<boolean>} whether the message was dispatched
   * @private
   */
  async _ingestPropagationData(lxmfData) {
    if (!this.deliveryDest || !this.deliveryDest.destinationHash) return false;
    const destinationHash = lxmfData.subarray(0, 16);
    if (toHex(destinationHash) !== toHex(this.deliveryDest.destinationHash)) {
      return false;
    }
    const message = await Message.fromPropagationData(
      lxmfData,
      this.deliveryDest,
    );
    if (!message) return false;
    const senderIdentity = await this.rns.transport.recallIdentity(
      message.sourceHash,
    );
    return this._dispatchMessage(message, null, senderIdentity ?? undefined);
  }

  /**
   * Throws when a `/get` response is a peer error code.
   * @param {any} response
   * @private
   */
  _throwOnPeerError(response) {
    if (typeof response === "number" && response >= 0xf0) {
      throw new Error(
        `Propagation node returned error code 0x${response.toString(16)}`,
      );
    }
  }

  /**
   * Sets up event listeners for both direct packets and incoming link requests.
   * @private
   */
  _setupListeners() {
    const deliveryDest = this.deliveryDest;
    const expectedDestHash = deliveryDest?.destinationHash;
    if (!expectedDestHash) {
      throw new Error(
        "Cannot set up listeners: delivery destination not initialized",
      );
    }

    // 1. Listen for standard Single-Packet LXMF Messages
    /** @type {any} */ (this.deliveryDest).addEventListener(
      "data",
      async (/** @type {any} */ event) => {
        const { plaintext } = /** @type {any} */ (event).detail;
        try {
          await this._processIncomingMessage(plaintext, null, expectedDestHash);
        } catch (e) {
          log(
            "LXMF",
            `[!] Failed to process single-packet LXMF message: ${e}`,
            LogLevel.ERROR,
          );
        }
      },
    );

    // 2. Listen for Large LXMF Messages arriving via Links
    /** @type {any} */ (this.deliveryDest).addEventListener(
      "link_request",
      async (/** @type {any} */ event) => {
        log("LXMF", "[*] Incoming LXMF Link Request");

        try {
          // Use the clean callback we built into Destination.js
          const link = await /** @type {any} */ (this.deliveryDest).acceptLink(
            event.detail.packet,
            event.detail.receivingInterface ?? null,
          );
          if (!link) return; // malformed request, already dropped
          // Inject the caller-supplied bz2 module so any compressed inbound
          // resource can be decompressed (§10.2). Harmless when absent.
          link.bz2 = this.rns.compressionProvider || undefined;

          // Receive single-packet and large (Resource) LXMF messages over the
          // established link. Shared with outbound delivery links so replies
          // arriving on a link we initiated are dispatched too (Python calls
          // delivery_link_established on outbound direct links as well).
          this._attachLinkMessageListeners(link);

          // Python LXMF is not ready to receive messages until it has identified
          // We should park messages until we receive LINKIDENTIFY (or a timeout)
          const linkHex = toHex(link.linkId);
          this.pendingLinks.set(linkHex, true);
          const timer = setTimeout(() => {
            log("LXMF", `Timeout waiting for link ${linkHex} to identify`);
            this.pendingLinks.delete(linkHex);
            this.processPendingMessages(link.linkId);
          }, 10000);

          // Listen for identity on the link
          link.addEventListener(
            "identify",
            async (/** @type {any} */ event) => {
              try {
                if (timer) {
                  clearTimeout(timer);
                }

                const peerIdentity = event.detail.identity;
                const identityHash = await Identity.truncatedHash(
                  peerIdentity.publicKey,
                );
                log(
                  "LXMF",
                  `Received LINKIDENTIFY for ${toHex(identityHash)} (${linkHex})`,
                );

                // 2. CRITICAL: Derive and store by the LXMF Address (sourceHash)
                const peerDeliveryDest = await Destination.OUT(
                  "lxmf.delivery",
                  DestType.SINGLE,
                  peerIdentity,
                  this.rns,
                );

                // Map the LXMF Address to the Identity Key
                if (!peerDeliveryDest.destinationHash) {
                  throw new Error(
                    "Failed to derive peer delivery destination hash",
                  );
                }
                await this.rns.transport.rememberIdentity(
                  identityHash,
                  peerDeliveryDest.destinationHash,
                  peerIdentity.publicKey,
                );

                // §16: a peer that sent LINKIDENTIFY has communicated with
                // us over this link — mark their delivery destination for
                // persistence so the learned identity survives a restart.
                // Without this, an identity learned only via an inbound
                // link (no announce heard) is forgotten on relaunch.
                this.rns.persistor?.markContacted(
                  peerDeliveryDest.destinationHash,
                );

                this.pendingLinks.delete(linkHex);
                this.processPendingMessages(link.linkId);
              } catch (e) {
                log(
                  "ROUTER",
                  `Failed to derive LXMF destination for peer from link: ${e}`,
                  LogLevel.ERROR,
                );
              }
            },
          );
        } catch (e) {
          log(
            "LXMF",
            `[!] Failed to respond to LXMF link request: ${e}`,
            LogLevel.ERROR,
          );
        }
      },
    );

    // 3. Listen for validated announces from the transport (SPEC §4.5) and
    //    decode the lxmf.delivery `app_data` (§4.3) so the app layer learns
    //    peer display names / stamp costs without a separate handshake.
    //    Self-echo for local destinations is already filtered by the transport
    //    (§9.5), so we only see remote announces here.
    this.rns.transport.addEventListener("announce", (event) => {
      const { destinationHash, identity, appData } =
        /** @type {CustomEvent} */ (event).detail;
      this.dispatchEvent(
        new CustomEvent("peer", {
          detail: {
            destinationHash,
            identity,
            appData: parseAnnounceAppData(appData),
          },
        }),
      );
      // Autopeer: a `lxmf.propagation` announce advertises the node's costs in
      // its app_data. If autopeering is on and the announced peering cost is
      // within our threshold — and the announce is within the autopeer hop
      // depth (Python `autopeer_maxdepth`) — establish a peering
      // relationship (Python lxmd). The peer() cap bounds the total.
      if (this.autopeerEnabled && this.propagationNode) {
        const hops =
          /** @type {CustomEvent} */ (event).detail?.packet?.hops ?? 0;
        const pn = parsePropagationNodeAppData(appData);
        if (
          pn &&
          pn.nodeState &&
          hops <= this.autopeerMaxDepth &&
          pn.peeringCost <= this.autopeerMaxPeeringCost &&
          !this.peers.has(toHex(destinationHash))
        ) {
          this.peer(destinationHash, {
            stampCost: pn.stampCost,
            stampCostFlexibility: pn.stampCostFlexibility,
            peeringCost: pn.peeringCost,
            perTransferLimitKb: pn.perTransferLimitKb,
            perSyncLimitKb: pn.perSyncLimitKb,
          });
          log(
            "LXMF",
            `Auto-peered with propagation node ${toHex(destinationHash)} (peering cost ${pn.peeringCost})`,
            LogLevel.NOTICE,
          );
        }
      }
      // A just-validated announce may have made a previously-unknown sender's
      // identity available, so re-process any messages parked waiting for it
      // (first-contact opportunistic delivery). Harmless when nothing is
      // parked; not awaited so announce handling never blocks the transport.
      this.processAllPendingMessages().catch((/** @type {any} */ e) => {
        log(
          "LXMF",
          `Re-processing parked messages failed: ${e}`,
          LogLevel.DEBUG,
        );
      });
    });
  }

  /**
   * Processes a raw LXMF message wire buffer.
   * @param {Uint8Array} wireData
   * @param {Uint8Array|null} linkId
   * @param {Uint8Array} [expectedDestHash]
   * @private
   */
  async _processIncomingMessage(wireData, linkId, expectedDestHash) {
    if (wireData.length < 80) {
      throw new Error("LXMF message too short to contain required headers");
    }

    const linkHex = linkId ? toHex(linkId) : null;

    // 1. Deserialize the message immediately
    const message = await Message.deserialize(wireData, expectedDestHash);

    log("LXMF", `Incoming message from source ${toHex(message.sourceHash)}`);

    // 2. Validate signature against the SENDER'S public key
    const senderIdentity = await this.rns.transport.recallIdentity(
      message.sourceHash,
    );

    if (!senderIdentity) {
      // Park the message until the sender's identity is learned: for link
      // delivery that happens on LINKIDENTIFY; for opportunistic delivery
      // (linkId == null) it happens when the sender's announce — solicited
      // by the path request below — arrives and triggers
      // processAllPendingMessages. Parked per-link in buckets (a sender may
      // deliver several messages before identifying; previously all of them
      // shared one slot per link and silently clobbered each other), capped
      // at {@link MAX_PARKED_MESSAGES} in total and dropped wholesale when
      // their link closes (see _attachLinkMessageListeners).
      const key = this._pendingMessageKey(linkId);
      const bucket = this.pendingMessages.get(key) ?? [];
      const alreadyParked = bucket.some(
        (entry) => toHex(entry.sourceHash) === toHex(message.sourceHash),
      );
      bucket.push({ wireData, linkId, sourceHash: message.sourceHash });
      this.pendingMessages.set(key, bucket);
      this._capParkedMessages();
      log(
        "LXMF",
        `Identity unknown for ${toHex(message.sourceHash)}; requesting path`,
      );
      // Solicit the sender's identity/path (SPEC §7.2) the first time we park
      // for it, so a first-contact opportunistic message isn't stuck forever
      // waiting for an announce the peer may not emit on its own. Re-requests
      // are suppressed per sender by `alreadyParked` to avoid flooding on
      // every re-process triggered by unrelated announces.
      if (!alreadyParked) {
        try {
          await this.rns?.transport?.requestPath(message.sourceHash);
        } catch (/** @type {any} */ e) {
          log("LXMF", `Failed to request path: ${e}`, LogLevel.WARNING);
        }
      }
      return;
    }

    // The sender identity is already known, so there is no need to wait for
    // LINKIDENTIFY. Python's lxmf_delivery delivers immediately in this case;
    // we match that behaviour and only park when the identity is unknown.
    // Only this message's own parked entry (if any) is removed — the bucket
    // may still hold other senders' messages whose identities are unknown.
    const parkedKey = this._pendingMessageKey(linkId);
    const parkedBucket = this.pendingMessages.get(parkedKey);
    if (parkedBucket) {
      const idx = parkedBucket.findIndex(
        (entry) => entry.wireData === wireData,
      );
      if (idx !== -1) {
        parkedBucket.splice(idx, 1);
        if (parkedBucket.length === 0) this.pendingMessages.delete(parkedKey);
      }
    }

    // 3. Verify the signature with §5.6 msgpack-variant tolerance.
    if (!(await message.verifySignature(senderIdentity))) {
      throw new Error(
        "Invalid LXMF message signature: Cryptographic proof failed.",
      );
    }

    // §16: a validated inbound message means we've communicated with the
    // sender — remember their identity/ratchet/path across restarts.
    this.rns.persistor?.markContacted(message.sourceHash);

    // 4. Dispatch to the UI layer
    this._dispatchMessage(message, linkId);
  }

  /**
   * Dispatches a fully-received, signature-verified message to listeners as a
   * `message` event. When `senderIdentity` is provided the signature is
   * re-checked and a failure raises (cryptographic proof failed), and when it is
   * `null` (for example a paper message whose sender we have not announced with yet)
   * the message is still delivered, mirroring Python's
   * `lxmf_delivery` SOURCE_UNKNOWN behavior.
   *
   * Deduplicates by message id before dispatching (the Python reference's
   * has-message check): every delivery of the same wire message (over a
   * link, as an opportunistic packet, via a propagation-node sync, through the
   * embedded node's local delivery, or re-ingested from a paper URI) carries
   * the same id, so the second and later copies are dropped instead of
   * re-dispatched (which would re-run message handlers and duplicate replies).
   * Returns whether the message was dispatched, and `false` means it was a
   * duplicate.
   *
   * @param {Message} message
   * @param {Uint8Array|null} linkId
   * @param {Identity} [senderIdentity] - optional pre-recalled sender identity.
   * @returns {Promise<boolean>}
   * @private
   */
  async _dispatchMessage(message, linkId, senderIdentity) {
    if (senderIdentity && !(await message.verifySignature(senderIdentity))) {
      throw new Error(
        "Invalid LXMF message signature: Cryptographic proof failed.",
      );
    }

    if (message.messageId && message.messageId.length > 0) {
      const messageIdHex = toHex(message.messageId);
      if (this.locallyDeliveredMessageIds.has(messageIdHex)) {
        log(
          "LXMF",
          `Ignored already received message ${messageIdHex} from ${toHex(
            message.sourceHash,
          )}`,
          LogLevel.DEBUG,
        );
        return false;
      }
      this._rememberDelivered(messageIdHex);
    }

    this.dispatchEvent(
      new CustomEvent("message", {
        detail: {
          message,
          link: linkId,
        },
      }),
    );
    return true;
  }

  /**
   * Map key for a parked-message bucket: hex(link_id), or `"opportunistic"`
   * for linkless delivery.
   * @param {Uint8Array|null} linkId
   * @returns {string}
   * @private
   */
  _pendingMessageKey(linkId) {
    return linkId ? toHex(linkId) : "opportunistic";
  }

  /**
   * Enforces {@link MAX_PARKED_MESSAGES} across every bucket, dropping the
   * oldest parked messages first (bucket insertion order, then order within
   * the bucket).
   * @private
   */
  _capParkedMessages() {
    let total = 0;
    for (const bucket of this.pendingMessages.values()) {
      total += bucket.length;
    }
    for (const [key, bucket] of this.pendingMessages) {
      while (bucket.length > 0 && total > MAX_PARKED_MESSAGES) {
        bucket.shift();
        total--;
      }
      if (bucket.length === 0) this.pendingMessages.delete(key);
      if (total <= MAX_PARKED_MESSAGES) break;
    }
  }

  /**
   * Call this when a new Identity is cached (for example, in your IDENTIFY handler).
   * It checks if any parked messages are now ready for processing.
   *
   * Pass `null` to re-process an opportunistic (linkless) parked message.
   * @param {Uint8Array|null} linkId
   */
  async processPendingMessages(linkId) {
    const key = this._pendingMessageKey(linkId);
    const hashHex = linkId ? toHex(linkId) : "opportunistic";
    const expectedDestHash = this.deliveryDest?.destinationHash;
    if (!expectedDestHash) {
      return;
    }
    const bucket = this.pendingMessages.get(key);
    if (bucket && bucket.length > 0) {
      log(
        "LXMF",
        `Identity acquired. Re-processing parked message for ${hashHex}`,
      );
      // Take the whole bucket out first: re-processing re-parks the entries
      // whose identities are still unknown, and mutating while iterating the
      // live bucket would revisit them.
      const entries = [...bucket];
      this.pendingMessages.delete(key);
      for (const entry of entries) {
        try {
          await this._processIncomingMessage(
            entry.wireData,
            entry.linkId,
            expectedDestHash,
          );
        } catch (/** @type {any} */ e) {
          log(
            "LXMF",
            `Re-processing parked message failed: ${e}`,
            LogLevel.ERROR,
          );
        }
      }
    }
  }

  /**
   * Re-processes every parked message whose sender identity may now be known
   * (typically called after a just-validated announce made a previously-
   * unknown identity available, that is, first-contact opportunistic delivery).
   *
   * Each entry is fed back through {@link _processIncomingMessage}: if the
   * identity is still unknown it is re-parked (without re-requesting the
   * path, guarded by `alreadyParked`), otherwise it is verified and
   * dispatched. Safe and cheap to call when nothing is parked.
   *
   * @returns {Promise<void>}
   */
  async processAllPendingMessages() {
    const expectedDestHash = this.deliveryDest?.destinationHash;
    if (!expectedDestHash || this.pendingMessages.size === 0) {
      return;
    }
    // Snapshot the buckets: _processIncomingMessage mutates the map (deletes
    // on success, re-parks on a still-unknown identity), so iterating the
    // live map could skip or revisit entries.
    const entries = [];
    for (const bucket of this.pendingMessages.values()) {
      entries.push(...bucket);
    }
    this.pendingMessages.clear();
    for (const entry of entries) {
      try {
        await this._processIncomingMessage(
          entry.wireData,
          entry.linkId,
          expectedDestHash,
        );
      } catch (/** @type {any} */ e) {
        log(
          "LXMF",
          `Re-processing parked message failed: ${e}`,
          LogLevel.DEBUG,
        );
      }
    }
  }

  /**
   * Ingests a paper message delivered as an `lxm://` URI (`LXMRouter.ingest_lxm_uri`).
   *
   * The URI body is base64-decoded into the paper payload, de-duplicated by its
   * `transient_id` (so re-ingesting the same QR/URI is a no-op), decrypted with
   * the local `lxmf.delivery` destination, and dispatched through the same
   * `message` event path as a network-delivered message. Paper messages always
   * disable stamp enforcement (`LXMRouter.lxmf_propagation` is_paper_message).
   *
   * The sender's signature is verified when their identity is already known
   * (recalled from a prior announce), and otherwise the message is still delivered
   * with an unverified signature, exactly like the Python reference.
   *
   * @param {string} uri - The `lxm://` paper message URI.
   * @returns {Promise<Message|null>} The reconstructed message, or `null` when
   *   the URI is not addressed to this node (decryption fails) or was already
   *   ingested.
   */
  async ingestUri(uri) {
    if (!this.deliveryDest) {
      throw new Error("Router not initialized; call init() first.");
    }
    const paperData = Message.paperDataFromUri(uri);
    const transientId = await Message.transientIdFromPropagationData(paperData);
    const transientHex = toHex(transientId);
    if (this.processedTransientIds.has(transientHex)) {
      log("LXMF", `Paper message ${transientHex} already ingested; ignoring.`);
      return null;
    }
    this._rememberProcessedTransientId(transientHex);

    const message = await Message.fromPaperData(paperData, this.deliveryDest);
    if (!message) {
      log("LXMF", "Paper URI not addressed to this node (decryption failed).");
      return null;
    }

    log("LXMF", `Ingested paper message from ${toHex(message.sourceHash)}`);
    const senderIdentity = await this.rns.transport.recallIdentity(
      message.sourceHash,
    );
    await this._dispatchMessage(message, null, senderIdentity ?? undefined);
    return message;
  }

  /**
   * Serializes and sends an LXMF message.
   *
   * Delivery method mirrors the Python reference:
   *   - a provided `linkId` is reused (DIRECT over an existing link),
   *   - otherwise a DIRECT link to the recipient is established (and cached),
   *   - if no DIRECT link can be established, it falls back to a single
   *     opportunistic packet.
   *
   * On a link this initiates, LINKIDENTIFY is sent once before the message DATA
   * (Python LXMF otherwise drops packets that arrive before identify), and the
   * link is wired to receive replies (backchannel).
   *
   * @param {Message} message
   * @param {Identity} senderIdentity
   * @param {Uint8Array|null} linkId
   * @returns {Promise<void>}
   */
  /**
   * Serializes and sends an LXMF message.
   *
   * Delivery method mirrors the Python reference with automated fallback:
   *   - a provided `linkId` is reused (DIRECT over an existing link),
   *   - otherwise a DIRECT link to the recipient is established (and cached),
   *   - if DIRECT link fails or cannot be established, it escalates according to `fallback`
   *     ("opportunistic" -> "propagation" -> "none").
   *
   * On a link this initiates, LINKIDENTIFY is sent once before the message DATA
   * (Python LXMF otherwise drops packets that arrive before identify), and the
   * link is wired to receive replies (backchannel).
   *
   * @param {Message} message
   * @param {Identity} senderIdentity
   * @param {Uint8Array | {
   *   linkId?: Uint8Array | null,
   *   fallback?: "opportunistic" | "propagation" | "none",
   *   solicit?: boolean,
   *   timeoutMs?: number,
   * } | null} [optionsOrLinkId]
   * @returns {Promise<void>}
   */
  async send(message, senderIdentity, optionsOrLinkId = {}) {
    const options =
      optionsOrLinkId instanceof Uint8Array
        ? { linkId: optionsOrLinkId }
        : (optionsOrLinkId ?? {});

    const {
      linkId: explicitLinkId = null,
      fallback = "opportunistic",
      solicit = true,
      timeoutMs = 30_000,
    } = options;

    const { messageId, wireData } = await message.serialize(senderIdentity);
    log("LXMF", `DEBUG: Sending LXMF Message ID: ${toHex(messageId)}`);
    log("LXMF", `DEBUG: Sending to ${toHex(message.destinationHash)}`);

    let linkDeliveryError = null;

    // 1. Link delivery: explicit linkId or newly established DIRECT link
    let targetLinkId = explicitLinkId;
    if (!targetLinkId) {
      try {
        const directLink = await this._establishDirectLink(
          message.destinationHash,
          { solicit, timeoutMs },
        );
        if (directLink) {
          const linkKey = toHex(directLink.linkId);
          if (!this.attachedLinks.has(linkKey)) {
            this._attachLinkMessageListeners(directLink);
            this.attachedLinks.add(linkKey);
          }
          targetLinkId = directLink.linkId;
        }
      } catch (err) {
        linkDeliveryError = err;
      }
    }

    if (targetLinkId) {
      try {
        await this._sendOverLink(
          targetLinkId,
          senderIdentity,
          message.destinationHash,
          wireData,
          timeoutMs,
        );
        return;
      } catch (err) {
        log(
          "LXMF",
          `Direct link send failed: ${err}; evaluating fallback`,
          LogLevel.DEBUG,
        );
        linkDeliveryError = err;
      }
    }

    if (fallback === "none") {
      throw (
        linkDeliveryError ||
        new Error(
          `Cannot deliver to ${toHex(
            message.destinationHash,
          )}: direct link delivery failed and fallback is "none"`,
        )
      );
    }

    // 2. Opportunistic delivery fallback
    let opportunisticError = null;
    if (fallback === "opportunistic" || fallback === "propagation") {
      try {
        await this._sendOpportunistic(message, wireData, {
          solicit,
          timeoutMs,
        });
        return;
      } catch (err) {
        log(
          "LXMF",
          `Opportunistic delivery failed: ${err}; evaluating fallback`,
          LogLevel.DEBUG,
        );
        opportunisticError = err;
      }
    }

    // 3. Propagation node fallback
    if (fallback === "propagation") {
      if (this.outboundPropagationNode) {
        await this.submitToPropagationNode(message, senderIdentity);
        return;
      }
      throw new Error(
        `Cannot deliver to ${toHex(
          message.destinationHash,
        )}: direct and opportunistic failed, and no outbound propagation node is configured`,
      );
    }

    throw (
      opportunisticError ||
      linkDeliveryError ||
      new Error(`Cannot deliver message to ${toHex(message.destinationHash)}`)
    );
  }

  /**
   * Transmits pre-serialized wireData over an existing active link, handling
   * identify, Resource switching for large bodies, and DATA packet sending.
   *
   * @param {Uint8Array} linkId
   * @param {Identity} senderIdentity
   * @param {Uint8Array} destinationHash
   * @param {Uint8Array} wireData
   * @param {number} [timeoutMs]
   * @returns {Promise<void>}
   * @private
   */
  async _sendOverLink(
    linkId,
    senderIdentity,
    destinationHash,
    wireData,
    timeoutMs,
  ) {
    const linkKey = toHex(linkId);
    const link = this.rns.transport.activeLinks.get(linkKey);
    if (!link) {
      throw new Error(`Link ${linkKey} is not active in transport`);
    }
    await link.whenActive(timeoutMs);
    if (link.initiator && !this.identifiedLinks.has(linkKey)) {
      await link.identify(senderIdentity);
      this.identifiedLinks.add(linkKey);
    }
    if (wireData.length > link.mdu) {
      if (!link.bz2)
        link.bz2 =
          /** @type {any} */ (this.rns.compressionProvider) || undefined;
      const resource = new Resource({
        data: wireData,
        link,
        bz2: link.bz2,
      });
      await resource.advertise();
      await this._awaitOutgoingResource(resource, link);
      return;
    }
    const linkPacket = new Packet({
      packetType: PacketType.DATA,
      contextFlag: true,
      contextByte: ContextType.NONE,
      destinationHash,
      destinationType: DestType.SINGLE,
      transportType: 0,
      payload: wireData,
    });
    await this.rns.transport.sendPacket(linkPacket, linkId);
  }

  /**
   * Opportunistic fallback delivery: a single encrypted DATA packet addressed
   * directly to the recipient's lxmf.delivery destination (LXMF.md §5.1).
   *
   * The leading destination hash is stripped from the LXMF body. It is
   * conveyed by the outer Reticulum packet envelope and re-prepended by the
   * receiver (matching the Python reference). The remainder is encrypted
   * with the recipient's public key via Destination.send, exactly mirroring
   * the Python reference's opportunistic packet form.
   *
   * The send is **settled**, not fire-and-forget: the tracked packet receipt
   * is awaited, so the returned promise resolves only once the receiver's
   * PROOF arrives (Python's per-message delivery state) and **rejects** when
   * the proof wait times out. The mesh silently dropped the packet (stale
   * path, offline recipient, and more). Without this, callers reported success at
   * framer-write time and never learned delivery was failing.
   *
   * Factored out of {@link send} so the opportunistic path stays reachable as a
   * fallback once DIRECT delivery became the default, and is unit-testable in
   * isolation.
   *
   * @param {Message} message
   * @param {Uint8Array} wireData - pre-serialized LXMF body (from
   *   `message.serialize`).
   * @param {{ solicit?: boolean, timeoutMs?: number }} [options]
   * @returns {Promise<void>}
   * @private
   */
  async _sendOpportunistic(message, wireData, options = {}) {
    const { solicit = true, timeoutMs = 30_000 } = options;
    const DESTINATION_LENGTH = Identity.TRUNCATED_HASH_LENGTH;
    let peerIdentity = await this.rns.transport.recallIdentity(
      message.destinationHash,
    );
    if (
      !peerIdentity &&
      solicit &&
      typeof this.rns.transport.recallOrSolicitIdentity === "function"
    ) {
      try {
        peerIdentity = await this.rns.transport.recallOrSolicitIdentity(
          message.destinationHash,
          timeoutMs,
        );
      } catch {
        // Will throw below
      }
    }
    if (!peerIdentity) {
      throw new UnknownIdentityError(message.destinationHash);
    }
    const peerDestination = await Destination.OUT(
      "lxmf.delivery",
      DestType.SINGLE,
      peerIdentity,
      this.rns,
    );
    const opportunisticPacket = new Packet({
      packetType: PacketType.DATA,
      contextFlag: true,
      contextByte: ContextType.NONE,
      destinationHash: message.destinationHash,
      destinationType: DestType.SINGLE,
      transportType: 0,
      payload: wireData.subarray(DESTINATION_LENGTH),
    });
    const receipt = await peerDestination.send(opportunisticPacket);
    if (receipt instanceof PacketReceipt) {
      const status = await receipt.whenSettled();
      if (status !== ReceiptStatus.DELIVERED) {
        throw new Error(
          `Opportunistic delivery to ${toHex(
            message.destinationHash,
          )} failed: no delivery proof was received from the recipient`,
        );
      }
    }
  }

  /**
   * Requests a path to `destinationHash` and resolves once one is known (a
   * path-response announce was ingested), or after `timeoutMs` if no path
   * appears. Mirrors the Python reference's DIRECT delivery (path request +
   * wait): a link initiated with no known path
   * broadcasts its LINKREQUEST, which a multi-hop peer never receives.
   *
   * No-op (resolves `true` immediately) when a path is already known, or when
   * the transport lacks the path-discovery API (mock/test transports).
   *
   * @param {Uint8Array} destinationHash
   * @param {number} timeoutMs
   * @returns {Promise<boolean>} `true` if a path is known on return.
   * @private
   */
  async _requestAndAwaitPath(destinationHash, timeoutMs) {
    const transport = /** @type {any} */ (this.rns?.transport);
    if (!transport) return false;
    // A usable path is one that exists *and* is not marked UNRESPONSIVE by a
    // failed proof/link attempt — a stale-but-present route must not block
    // re-solicitation (Python: LXMF's rediscovery after failed attempts).
    const usablePath = () =>
      typeof transport.hasPath === "function" &&
      transport.hasPath(destinationHash) &&
      !(
        typeof transport.pathIsUnresponsive === "function" &&
        transport.pathIsUnresponsive(destinationHash)
      );
    if (usablePath()) {
      return true;
    }
    if (typeof transport.requestPath !== "function") return false;
    const destHex = toHex(destinationHash);
    log(
      "LXMF",
      `No usable path to ${destHex}; requesting before DIRECT link`,
      LogLevel.DEBUG,
    );
    try {
      await transport.requestPath(destinationHash);
    } catch {
      // Best effort — the wait below still gives a late response a chance.
    }
    // A fast path response may already have been ingested.
    if (usablePath()) {
      return true;
    }
    return new Promise((resolve) => {
      let settled = false;
      /** @type {(result: boolean) => void} */
      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        transport.removeEventListener("announce", onAnnounce);
        resolve(result);
      };
      /** @param {any} ev */
      const onAnnounce = (ev) => {
        const dh = ev?.detail?.destinationHash;
        if (
          dh &&
          toHex(dh) === destHex &&
          typeof transport.hasPath === "function" &&
          transport.hasPath(destinationHash)
        ) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      transport.addEventListener("announce", onAnnounce);
    });
  }

  /**
   * Establishes (or reuses a cached) DIRECT delivery link to an `lxmf.delivery`
   * destination (the Python reference's direct links).
   *
   * DIRECT delivery is the default outbound method in the Python reference and
   * the channel mobile LXMF clients listen on for replies. Returns the link, or
   * `null` when the recipient's identity is unknown or the handshake fails /
   * times out. The caller must then fall back to opportunistic delivery.
   *
   * @param {Uint8Array} destinationHash
   * @param {{ solicit?: boolean, timeoutMs?: number }} [options]
   * @returns {Promise<import("@reticulum/core").Link|null>}
   * @private
   */
  async _establishDirectLink(destinationHash, options = {}) {
    const { solicit = true, timeoutMs = DIRECT_LINK_TIMEOUT_MS } = options;
    const destHex = toHex(destinationHash);
    const cached = this.directLinks.get(destHex);
    if (cached && cached.status === LinkStatus.ACTIVE) {
      return cached;
    }
    this.directLinks.delete(destHex);

    let peerIdentity = await this.rns.transport.recallIdentity(destinationHash);
    if (
      !peerIdentity &&
      solicit &&
      typeof this.rns.transport.recallOrSolicitIdentity === "function"
    ) {
      try {
        peerIdentity = await this.rns.transport.recallOrSolicitIdentity(
          destinationHash,
          timeoutMs,
        );
      } catch {
        // Handled below
      }
    }
    if (!peerIdentity) {
      log(
        "LXMF",
        `Cannot establish DIRECT link: identity unknown for ${destHex}`,
        LogLevel.DEBUG,
      );
      return null;
    }
    // § DIRECT delivery, matching the Python reference: a LINKREQUEST with no
    // known path is
    // broadcast and won't reach a multi-hop peer (it just times out). If we
    // have no path, request one and wait for the announce before initiating —
    // this is what recovers a stale/expired path after a restart.
    await this._requestAndAwaitPath(destinationHash, PATH_REQUEST_WAIT_MS);
    try {
      const peerDestination = await Destination.OUT(
        "lxmf.delivery",
        DestType.SINGLE,
        peerIdentity,
        this.rns,
      );
      const link = await Link.initiate(peerDestination, this.rns.transport);
      await link.whenActive(timeoutMs);
      // Inject the compression provider: the peer may send large LXMF
      // messages back over this link as compressed Resources (§10.2), and
      // Python peers auto-compress by default. Harmless when absent.
      link.bz2 = this.rns.compressionProvider || undefined;
      // Evict from the cache when the link comes down so the next send
      // re-establishes a fresh one (matching the Python reference, which
      // drops the cached link on close).
      const newLinkKey = toHex(link.linkId);
      link.addEventListener("statuschange", (/** @type {any} */ ev) => {
        if (ev.detail.status === LinkStatus.CLOSED) {
          if (this.directLinks.get(destHex) === link) {
            this.directLinks.delete(destHex);
          }
          this.attachedLinks.delete(newLinkKey);
          this.identifiedLinks.delete(newLinkKey);
        }
      });
      this.directLinks.set(destHex, link);
      log(
        "LXMF",
        `Established DIRECT delivery link to ${destHex}`,
        LogLevel.DEBUG,
      );
      return link;
    } catch (/** @type {any} */ e) {
      log(
        "LXMF",
        `DIRECT link to ${destHex} failed, falling back to opportunistic: ${e}`,
        LogLevel.WARNING,
      );
      // Matching the Python reference: "The link to … was never
      // activated, retrying path request" — a link that cannot be
      // established over a known route means the route is dead. Expire it
      // and request a fresh path (MI-gated) so the next attempt — ours or an
      // opportunistic fallback's — doesn't ride the dead route forever.
      const transport = /** @type {any} */ (this.rns?.transport);
      try {
        transport?.routingTable?.expireRoute?.(destinationHash);
        await transport?.requestPathAuto?.(destinationHash);
      } catch {
        /* best effort */
      }
      return null;
    }
  }

  /**
   * Attaches the inbound `data` and `resource` listeners that feed
   * link-delivered LXMF messages through {@link _processIncomingMessage}.
   *
   * Called for both inbound (accepted) links and outbound delivery links we
   * initiate: an outbound link becomes a backchannel once we have sent over it
   * (Python calls `delivery_link_established` on outbound direct links), so
   * replies arriving on it are dispatched rather than silently dropped.
   *
   * @param {import("@reticulum/core").Link} link
   * @private
   */
  _attachLinkMessageListeners(link) {
    const expectedDestHash = this.deliveryDest?.destinationHash;
    if (!expectedDestHash) return;
    // A closed link can never deliver the LINKIDENTIFY its parked messages
    // are waiting for — drop the bucket on close, or every link that sent a
    // message before identifying (and never announced) pins its parked wire
    // buffers for the router's lifetime.
    const parkedKey = toHex(link.linkId);
    link.addEventListener("statuschange", (/** @type {any} */ ev) => {
      if (ev.detail?.status === LinkStatus.CLOSED) {
        this.pendingMessages.delete(parkedKey);
      }
    });
    link.addEventListener("data", async (/** @type {any} */ pktEvent) => {
      // dispatchEvent discards listener promises: without this guard a
      // processing failure would surface as an unhandled rejection and crash
      // the process under Node's default --unhandled-rejections=throw.
      try {
        await this._processIncomingMessage(
          /** @type {any} */ (pktEvent).detail.packet.payload,
          pktEvent.detail.link,
          expectedDestHash,
        );
      } catch (/** @type {any} */ err) {
        log(
          "LXMF",
          `[!] Failed to process LXMF message over link: ${err}`,
          LogLevel.ERROR,
        );
      }
    });
    link.addEventListener("resource", (/** @type {any} */ resEvent) => {
      const resource = /** @type {any} */ (resEvent).detail.resource;
      resource
        .whenComplete()
        .then(() => {
          this._processIncomingMessage(
            /** @type {Uint8Array} */ (resource.data),
            link.linkId,
            expectedDestHash,
          );
        })
        .catch((/** @type {Error} */ err) => {
          log(
            "LXMF",
            `Incoming LXMF resource transfer failed: ${err}`,
            LogLevel.ERROR,
          );
        });
    });
  }
}
