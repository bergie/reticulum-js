/**
 * @file link.js
 * @description Reticulum Link: an ephemeral encrypted channel between two
 * destinations, established via a LINKREQUEST/LRPROOF handshake (LINKS.md §6).
 *
 * This module is the single source of truth for the Link protocol. Both the
 * initiator and responder handshake paths live here, and Destination only delegates.
 */

import { Identity } from "../core/identity.js";
import {
  ContextType,
  DestType,
  getEnumName,
  HeaderType,
  Packet,
  PacketType,
} from "../core/packet.js";
import { Resource, SplitResourceAssembler } from "../core/resource.js";
import { hkdf } from "../crypto/ciphers.js";
import {
  exportPublicKey,
  generateEd25519KeyPair,
  generateX25519KeyPair,
  importRawX25519PrivateKey,
} from "../crypto/keys.js";
import { Token } from "../crypto/token.js";
import { bytesEqual, concatBytes, toHex } from "../utils/encoding.js";
import { LogLevel, log } from "../utils/log.js";
import { MicroMsgPack } from "../utils/msgpack.js";
import { generateStampedKey, stampValid, stampValue } from "../utils/stamps.js";
import { Channel, LinkChannelOutlet } from "./channel.js";
import { TransportCore } from "./transport.js";

/** @enum {number} */
export const LinkStatus = {
  PENDING: 0,
  HANDSHAKE: 1,
  ACTIVE: 2,
  STALE: 3,
  CLOSED: 4,
};

/** @enum {number} */
export const LinkTeardownReason = {
  TIMEOUT: 0x01,
  INITIATOR_CLOSED: 0x02,
  DESTINATION_CLOSED: 0x03,
};

/**
 * Returns true if a packet on a Link must NOT be Token-encrypted.
 *
 * Mirrors the Python reference's `pack()` for a HEADER_1 packet whose
 * destination is a
 * Link (LINKS.md §6.7.1, §6.5). The not-encrypted branches are:
 *   - LINKREQUEST (handled separately, never reaches this predicate on a live link)
 *   - packet_type PROOF with context NONE         (regular link DATA proof)
 *   - packet_type PROOF with context RESOURCE_PRF (resource proof)
 *   - context RESOURCE    (resource parts encrypt themselves)
 *   - context KEEPALIVE
 *   - context CACHE_REQUEST
 * Everything else (LRRTT, LINKCLOSE, LINKIDENTIFY, RESOURCE_ADV/REQ/HMU/ICL/RCL,
 * CHANNEL, REQUEST, RESPONSE, NONE DATA) is Token-encrypted.
 *
 * @param {number} packetType
 * @param {number} contextByte
 * @returns {boolean}
 */
export function isLinkPacketUnencrypted(packetType, contextByte) {
  if (packetType === PacketType.PROOF) {
    return (
      contextByte === ContextType.NONE ||
      contextByte === ContextType.RESOURCE_PRF
    );
  }
  return (
    contextByte === ContextType.RESOURCE ||
    contextByte === ContextType.KEEPALIVE ||
    contextByte === ContextType.CACHE_REQUEST
  );
}

/**
 * Derives the 16-byte link_id from a serialized LINKREQUEST packet.
 *
 * `link_id = truncated_hash(low_flags || dest_hash || context || body)` with the
 * trailing MTU-discovery signaling bytes (if present) stripped before hashing,
 * so the id is invariant under signaling changes.
 *
 * @param {Packet} packet - a LINKREQUEST packet with `raw` populated
 * @returns {Promise<Uint8Array>}
 */
export async function linkIdFromLrPacket(packet) {
  const lowFlags = packet.raw[0] & 0x0f;
  const offset = packet.headerType === HeaderType.HEADER_2 ? 18 : 2;
  let body = packet.raw.subarray(offset);
  // Strip trailing signalling if the LINKREQUEST body is longer than EC_PUBLIC_KEY_SIZE.
  if (packet.payload.length > Link.EC_PUBLIC_KEY_SIZE) {
    const diff = packet.payload.length - Link.EC_PUBLIC_KEY_SIZE;
    body = body.subarray(0, body.length - diff);
  }
  const hashable = new Uint8Array(1 + body.length);
  hashable[0] = lowFlags;
  hashable.set(body, 1);
  return Identity.truncatedHash(hashable);
}

/**
 * A response marker for §11 request handlers: answer with a Resource that
 * carries the raw payload bytes plus separate response metadata (§10.4 `x`
 * flag). This is the JS form of the reference implementation's
 * file-with-metadata response, where the reply payload and its metadata
 * travel as one Resource transfer.
 *
 * The payload is transferred via the §10 Resource pipeline (even when it
 * would fit a single packet), optionally bz2-compressed, and the metadata is
 * delivered to the requester through the `onMetadata` option of
 * {@link Link.request}.
 */
export class ResourceResponse {
  /**
   * @param {Uint8Array} data - Raw response payload bytes.
   * @param {any} [metadata] - msgpack-encodable response metadata (max
   *   16 MiB-1 packed).
   */
  constructor(data, metadata) {
    this.data = data;
    this.metadata = metadata;
  }
}

/**
 * An ephemeral encrypted channel between two destinations.
 *
 * A Link is established through a LINKREQUEST/LRPROOF handshake which derives
 * shared session keys. Once ACTIVE, application packets are Token-encrypted
 * over the link. Provides inbound sequencing, keepalive/watchdog handling,
 * link identification, and resource advertisement transport.
 *
 * Construct via {@link Link.initiate} or {@link Link.accept}, and do not call the
 * constructor directly.
 */
export class Link extends EventTarget {
  /** Combined size of the two initiator ephemeral public keys (X25519 + Ed25519). */
  static EC_PUBLIC_KEY_SIZE = 64;

  /** Size of the optional MTU/mode signaling trailer on LINKREQUEST/LRPROOF. */
  static SIGNALLING_SIZE = 3;

  /** Default link mode (the only enabled mode in upstream RNS). */
  static MODE_AES256_CBC = 0x01;

  /** Default Reticulum MTU when MTU discovery is disabled or unavailable. */
  static DEFAULT_MTU = 500;

  // Keepalive cadence constants (matching the Python reference's Link)
  static KEEPALIVE_MAX_SECS = 360;
  static KEEPALIVE_MIN_SECS = 5;
  static KEEPALIVE_MAX_RTT_SECS = 1.75;
  static STALE_FACTOR = 2;

  /**
   * Multiplier on measured RTT used when computing the default REQUEST
   * response timeout (PROTOCOL-SPEC.md §11.5). Mirrors
   * `RNS.Link.TRAFFIC_TIMEOUT_FACTOR`. Verify against upstream if precise
   * timeout parity matters.
   */
  static TRAFFIC_TIMEOUT_FACTOR = 6;
  /**
   * Whether the link terminus corrects its path-table hop estimate when a
   * link handshake's packets traverse a different hop count than expected
   * (`RNS.Transport.ALLOW_LINK_PATH_REBALANCE`). Default on, matching upstream.
   */
  static ALLOW_LINK_PATH_REBALANCE = true;

  /**
   * Response-side grace term for the default REQUEST timeout
   * (PROTOCOL-SPEC.md §11.5). Mirrors
   * `RNS.Resource.RESPONSE_MAX_GRACE_TIME`. The same caveat applies.
   */
  static RESPONSE_MAX_GRACE_TIME_SECS = 4.0;

  /** Fixed multiplier on the response grace term (PROTOCOL-SPEC.md §11.5). */
  static RESPONSE_GRACE_FACTOR = 1.125;

  /**
   * Cap on remembered failed split-resource transfers (§10.3). Entries are
   * only added when a segment fails and are never individually pruned,
   * because without a cap a peer that keeps failing cheap split transfers grows the
   * set for the lifetime of the link. FIFO beyond the cap, matching the
   * `discoveryPrTags` dedup ring.
   */
  static MAX_FAILED_SPLIT_RESOURCES = 4096;

  /** @type {number} */
  mode = Link.MODE_AES256_CBC;

  /** @type {number} */
  rtt = 0;

  /** @type {number} */
  keepaliveInterval = Link.KEEPALIVE_MAX_SECS;

  /**
   * Wall-clock ms of the last keepalive *sent* on this link. Purely an
   * egress-cadence guard: unlike {@link Link#lastInboundTime} it
   * never counts toward liveness, because a keepalive we *sent* proves nothing about
   * the peer still being there. Gating pings on it also prevents a ping storm
   * while a pong is in flight or lost.
   * @type {number}
   */
  lastKeepaliveTime = 0;

  /** @type {number} */
  staleTime = Link.STALE_FACTOR * Link.KEEPALIVE_MAX_SECS;

  /** @type {Token|null} */
  token = null;

  /** @type {Uint8Array|null} */
  derivedKey = null;

  /** @type {number} */
  mtu = Link.DEFAULT_MTU;

  /** @type {number} */
  teardownReason = 0;

  /**
   * Wall-clock time (ms) at which the LINKREQUEST was sent (initiator) or
   * received (responder). Used to measure RTT.
   * @type {number}
   */
  requestTimeMs = 0;

  // RNS 1.6.0 link request stamps. `stampStatus` mirrors Python
  // `Link.stamp_status`: null while unstamped/unknown, true once validated.
  // `stampCost` records the achieved fractional stamp value (Python
  // `Link.stamp_cost` — confusingly named upstream: it holds the *value*).
  /** @type {boolean|null} */
  stampStatus = null;
  /** @type {number|null} */
  stampCost = null;

  /** @type {ReturnType<typeof setInterval> | null} */
  _watchdogTimer = null;

  /** @type {ReturnType<typeof setTimeout> | null} */
  _establishmentTimer = null;

  /** @type {Promise<void>} */
  _rxQueue = Promise.resolve();

  /** Pending outgoing resource payloads keyed by hex hash (RESOURCE_ADV/REQ). */
  pendingResources = new Map();

  /**
   * Initiator-side pending REQUESTs keyed by hex(request_id)
   * (PROTOCOL-SPEC.md §11.5). Each entry resolves/rejects its returned Promise
   * when the matching RESPONSE arrives or the timeout fires.
   *
   * `handedOut` tracks whether `request()` has returned the response promise
   * to a caller yet. Between registering the entry and returning the promise,
   * `request()` is still awaiting the transmit. During that window nobody
   * holds the promise, so settling it with a rejection would surface as an
   * unhandled rejection and crash the process. Unheld entries are settled
   * quietly instead (see `_failPendingRequest`), and `request()` rethrows the
   * recorded error once the transmit settles.
   * @type {Map<string, {resolve: Function, reject: Function, onMetadata: ((metadata: any) => void)|undefined, onProgress: ((info: any) => void)|undefined, timer: ReturnType<typeof setTimeout>, handedOut: boolean, settledQuietly: boolean, settleError: Error|null, settledSignal: Promise<undefined>, signalSettled: ((value: undefined) => void)|undefined}>}
   */
  pendingRequests = new Map();

  /**
   * Outgoing Resources (this side is the sender) keyed by hex(resource.hash)
   * (PROTOCOL-SPEC.md §10). Driven by `Resource.advertise` and fulfilled by
   * inbound RESOURCE_REQ, RESOURCE_PRF, and RESOURCE_RCL.
   * @type {Map<string, import("../core/resource.js").Resource>}
   */
  outgoingResources = new Map();

  /**
   * Incoming Resources (this side is the receiver) keyed by hex(resource.hash),
   * populated from RESOURCE_ADV, with parts routed by map_hash matching.
   * @type {Map<string, import("../core/resource.js").Resource>}
   */
  incomingResources = new Map();

  /**
   * Split-resource assemblers (§10.3) keyed by hex(originalHash), the first
   * segment's hash that ties all segments of one logical transfer together.
   * @type {Map<string, import("../core/resource.js").SplitResourceAssembler>}
   */
  splitResources = new Map();

  /**
   * Original hashes of split resources that failed mid-transfer. Late
   * segments for these are rejected instead of restarting an assembler.
   * @type {Set<string>}
   */
  failedSplitResources = new Set();

  /**
   * Injected bz2 module (PROTOCOL-SPEC.md §10.2 step 2). The library never
   * imports a compression dependency, and the application assigns this if it wants
   * Resource compression. When unset, compressed advertisements cannot be
   * decompressed locally and sender-side compression is skipped.
   * @type {import("../core/resource.js").Bzip2 | undefined}
   */
  bz2 = undefined;

  /**
   * Cap on advertised Resource size accepted inbound (§10.4 bomb defense).
   * Applications may lower this, and `null` keeps the {@link Resource} default.
   * @type {number | undefined}
   */
  maxResourceSize = undefined;

  /**
   * Lazy `Channel` for reliable typed message exchange over this link
   * (matching the Python reference's Link). Created on first {@link getChannel} call or
   * on the first inbound CHANNEL packet, and it shuts down when the link closes.
   * @type {Channel | null}
   * @private
   */
  _channel = null;

  /**
   * Low-level constructor. Prefer the `Link.initiate` / `Link.accept` factories.
   *
   * @param {object} opts
   * @param {import("../core/destination.js").Destination} opts.destination
   * @param {Uint8Array} opts.linkId
   * @param {import("../transport/transport.js").TransportCore} opts.transport
   * @param {boolean} opts.initiator
   * @param {CryptoKey} opts.ephemeralX25519Priv - This side's ephemeral X25519 private key.
   * @param {Uint8Array} [opts.ephemeralX25519Pub] - This side's ephemeral X25519 public key (raw 32 bytes).
   * @param {CryptoKey} [opts.ephemeralEd25519Priv] - Initiator's fresh ephemeral Ed25519 private key (link-proof signing).
   * @param {Uint8Array} [opts.peerX25519Pub] - Peer's ephemeral X25519 public key (raw 32 bytes).
   * @param {Uint8Array} [opts.peerEd25519Pub] - Peer's ephemeral Ed25519 public key (raw 32 bytes).
   *   Responder-only: the initiator's link-proof signing pub, captured from the
   *   LINKREQUEST body so the responder can verify initiator-signed link proofs (§6.5).
   * @param {number} [opts.mtu]
   * @param {number} [opts.mode]
   */
  constructor(opts) {
    super();
    this.destination = opts.destination;
    this.linkId = opts.linkId;
    this.transport = opts.transport;
    this.initiator = opts.initiator;
    this.ephemeralX25519Priv = opts.ephemeralX25519Priv;
    this.ephemeralX25519Pub = opts.ephemeralX25519Pub;
    this.ephemeralEd25519Priv = opts.ephemeralEd25519Priv ?? null;
    this.peerX25519Pub = opts.peerX25519Pub ?? null;
    this.peerEd25519Pub = opts.peerEd25519Pub ?? null;
    if (opts.mtu !== undefined) this.mtu = opts.mtu;
    if (opts.mode !== undefined) this.mode = opts.mode;
    this.lastInboundTime = Date.now();
    this._status = LinkStatus.PENDING;
    /** Cached verify-only CryptoKey imported from {@link peerEd25519Pub} (responder). */
    this._peerEd25519Key = null;
    /** Outbound CTX_NONE DATA packet hashes (hex → bytes) awaiting a link PROOF (§6.5). */
    this._pendingLinkProofs = new Map();
    /**
     * Hop count the link was initiated expecting (`Link.expected_hops`). Set
     * from `hopsTo(destination)` on the initiator and from the LINKREQUEST hop
     * count on the responder. `null` until then. The terminus rebalance
     * corrects both this and the path table if the real hop count differs.
     * @type {number|null}
     */
    this.expectedHops = null;
    /** Epoch ms of the last path-rebalance, or `null` if none (`Link.rebalanced`). */
    this.rebalanced = null;

    /**
     * The interface this link's traffic flows over: the interface the
     * LINKREQUEST arrived on (responder) or the LRPROOF arrived on
     * (initiator). Mirrors the Python reference's `Link.attached_interface`.
     *
     * The transport's {@link TransportCore.sendPacket} routes LINK-destination
     * packets (LRPROOF, link DATA, keepalives, teardown) over this interface
     * when no routing-table entry exists for the link id, because the link's return
     * path is its arrival interface for the link's lifetime, independent of
     * which interface happens to be the node's default.
     * @type {import("../interfaces/base.js").Interface | null}
     */
    this.attachedInterface = null;
    /**
     * The request window the most recently concluded incoming transfer on
     * this link had adapted to (Python `Link.last_resource_window`). New
     * incoming transfers seed their window from it, so repeated transfers
     * over one link (repeated peer syncs, repeated client fetches) resume
     * at the earned throughput instead of re-learning it from 4 parts per
     * round-trip every time.
     * @type {number|null}
     */
    this.lastResourceWindow = null;
  }

  /**
   * The current link status.
   * @returns {LinkStatus}
   */
  get status() {
    return this._status;
  }

  /**
   * Maximum plaintext bytes that fit in a single link DATA packet after
   * Token encryption and the HEADER_1 framing are applied
   * (PROTOCOL-SPEC.md §11.1, §5.2).
   *
   * The on-wire form of a link DATA packet is:
   *
   * ```
   * flags(1) hops(1) dest_hash(16) context(1)   iv(16) aes_ct hmac(32)
   * \---------------------- 19 ----------------/  \------ 48 ------/
   * ```
   *
   * PKCS#7 padding always adds 1 to 16 bytes (a full block when the plaintext is
   * itself a block multiple), so the largest plaintext `P` whose ciphertext
   * fits the remaining budget is the largest block-multiple ciphertext ≤
   * `(mtu − 67)` minus one byte. At the default `mtu = 500` this yields the
   * spec-pinned `MDU = 431` (wire packet 499 B, verified against RNS).
   *
   * @returns {number}
   */
  get mdu() {
    const HEADER1_SIZE = 19; // flags + hops + dest_hash + context
    const TOKEN_OVERHEAD = 48; // iv(16) + hmac(32), link-derived key form
    const AES_BLOCK = 16;
    const ciphertextBudget = this.mtu - HEADER1_SIZE - TOKEN_OVERHEAD;
    return Math.max(
      0,
      Math.floor(ciphertextBudget / AES_BLOCK) * AES_BLOCK - 1,
    );
  }

  /**
   * Transitions the link to a new status, emitting `statuschange`.
   * @param {LinkStatus} newStatus
   */
  set status(newStatus) {
    const reason =
      newStatus === LinkStatus.CLOSED
        ? ` (${getEnumName(LinkTeardownReason, this.teardownReason)})`
        : "";
    log(
      "Link",
      `Link ${toHex(this.linkId)} status is now ${getEnumName(LinkStatus, newStatus)}${reason}`,
      LogLevel.DEBUG,
    );
    const oldStatus = this._status;
    this._status = newStatus;
    if (oldStatus !== newStatus) {
      this.dispatchEvent(
        new CustomEvent("statuschange", {
          detail: { status: newStatus, oldStatus },
        }),
      );
      if (newStatus === LinkStatus.ACTIVE) {
        this._clearEstablishmentTimeout();
        this._startWatchdog();
      } else if (newStatus === LinkStatus.CLOSED) {
        this._clearEstablishmentTimeout();
        this._stopWatchdog();
        // Tear down the Channel first so its outlet timers / proof listener
        // are cleaned up before the link object becomes inert.
        this._channel?._shutdown();
        if (this.transport) this.transport.removeLink(this.linkId);
        // §11.5: fail any in-flight REQUESTs so their Promises don't dangle.
        this._rejectPendingRequests("Link closed before RESPONSE arrived");
        // §6.5: drop the pending CTX_NONE link-proof entries — a closed link
        // can never deliver the PROOFs they wait for, so leaving them would
        // leak map entries for the lifetime of the object.
        this._pendingLinkProofs.clear();
        // §10: cancel in-flight resource transfers. A closed link can never
        // deliver the remaining parts or proofs, so leaving the
        // registrations would retain the transfer buffers — and the link
        // itself, via its own maps — for the lifetime of the object. Waiters
        // observe the failure through the resource's `failed` event.
        for (const resource of this.outgoingResources.values()) {
          resource._linkClosed?.();
        }
        this.outgoingResources.clear();
        for (const resource of this.incomingResources.values()) {
          resource._linkClosed?.();
        }
        this.incomingResources.clear();
        // §7 leaf path-recovery: a pending link that
        // never reached ACTIVE means the path is bad. Expire it and rediscover
        // so the next attempt can pick an alternative next hop. Skipped for
        // links that were ACTIVE (a graceful teardown of a working link).
        // Guarded so test/lightweight transports without the path-health API
        // (and responder links whose destination is local) are unaffected.
        // The re-request uses the automated gate (PATH_REQUEST_MIN_INTERVAL_SECS = 20 s per
        // destination, the reference rediscovery discipline) so an app
        // retry loop over dead links cannot emit a PR per failure.
        const dh = this.destination?.destinationHash;
        if (
          oldStatus !== LinkStatus.ACTIVE &&
          dh &&
          typeof this.transport?.expirePath === "function"
        ) {
          this.transport.expirePath(dh);
          if (typeof this.transport.requestPathAuto === "function") {
            this.transport.requestPathAuto(dh).catch(() => {});
          } else if (typeof this.transport.requestPath === "function") {
            this.transport.requestPath(dh).catch(() => {});
          }
        }
      }
    }
  }

  /**
   * The reliable typed-message `Channel` for this link (the Python
   * reference's Link carries one lazily). Lazily created on first access (or on the first inbound
   * CHANNEL packet). Returns the same instance for the lifetime of the link.
   *
   * Register message classes with `channel.registerMessageType(...)` and
   * receive with `channel.addMessageHandler(cb)`, and send with
   * `channel.send(message)`.
   *
   * @returns {Channel}
   */
  getChannel() {
    if (this._channel === null) {
      this._channel = new Channel(new LinkChannelOutlet(this));
    }
    return this._channel;
  }

  /**
   * The default `whenActive` wait: the bitrate-adaptive establishment timeout
   * ({@link import("./transport.js").TransportCore.establishmentTimeout}) when
   * a transport and destination are available, else 15 s (establishment wait =
   * first-hop timeout + per-hop grace × hops).
   * @returns {number} milliseconds
   * @private
   */
  _defaultEstablishmentTimeoutMs() {
    const dh = this.destination?.destinationHash;
    if (
      this.transport &&
      dh &&
      typeof this.transport.establishmentTimeout === "function"
    ) {
      return this.transport.establishmentTimeout(dh) * 1000;
    }
    return 15000;
  }

  /**
   * Arms the establishment expiry (Python `Link.establishment_timeout`
   * parity): if the handshake has not completed within the transport's
   * establishment timeout, the link is closed locally with TIMEOUT. Without
   * this, handshake-phase links that never complete stay registered in the
   * transport's activeLinks forever, and every failed establishment leaks the
   * link object and its ephemeral key material. Both sides arm it: the
   * initiator waiting for the LRPROOF and the responder waiting for the
   * LRRTT. No LINKCLOSE is sent. The peer never confirmed the handshake,
   * and the reference only closes locally on establishment timeout.
   * @returns {void}
   * @private
   */
  _armEstablishmentTimeout() {
    if (this._establishmentTimer) return;
    const timeoutSecs =
      this.transport &&
      typeof this.transport.establishmentTimeout === "function"
        ? this.transport.establishmentTimeout(
            this.destination?.destinationHash ?? this.linkId,
          )
        : 15;
    /** @type {any} */
    const timer = setTimeout(() => {
      this._establishmentTimer = null;
      if (this.status !== LinkStatus.HANDSHAKE) return;
      log(
        "Link",
        `Link establishment timed out for ${toHex(this.linkId)}`,
        LogLevel.DEBUG,
      );
      this.teardownReason = LinkTeardownReason.TIMEOUT;
      this.status = LinkStatus.CLOSED;
      this.dispatchEvent(
        new CustomEvent("close", { detail: { link: this.linkId } }),
      );
    }, timeoutSecs * 1000);
    timer?.unref?.();
    this._establishmentTimer = timer;
  }

  /** @private */
  _clearEstablishmentTimeout() {
    if (this._establishmentTimer) {
      clearTimeout(this._establishmentTimer);
      this._establishmentTimer = null;
    }
  }

  /**
   * Resolves once the Link reaches ACTIVE status (immediately if it already
   * is). Callers that obtain a Link reference before the handshake finishes (for
   * example right after `Destination.createLink()` resolves) must `await`
   * this before sending application data, since the session token is only
   * derived once the handshake completes.
   *
   * Mirrors the gating the LXMF router applies in its outbound processing
   * before sending DIRECT messages.
   *
   * @param {number} [timeoutMs] - How long to wait for the handshake.
   *   Defaults to the bitrate-adaptive establishment timeout
   *   ({@link import("./transport.js").TransportCore.establishmentTimeout}), and it
   *   falls back to 15 s when no transport/destination is available.
   * @returns {Promise<Link>}
   */
  async whenActive(timeoutMs) {
    if (timeoutMs === undefined) {
      timeoutMs = this._defaultEstablishmentTimeoutMs();
    }
    if (this._status === LinkStatus.ACTIVE) {
      return this;
    }
    return new Promise((resolve, reject) => {
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      const onStatusChange = (/** @type {any} */ event) => {
        if (event.detail.status === LinkStatus.ACTIVE) {
          clearTimeout(timer);
          this.removeEventListener("statuschange", onStatusChange);
          resolve(this);
        } else if (event.detail.status === LinkStatus.CLOSED) {
          clearTimeout(timer);
          this.removeEventListener("statuschange", onStatusChange);
          reject(new Error("Link closed before it became active"));
        }
      };
      timer = setTimeout(() => {
        this.removeEventListener("statuschange", onStatusChange);
        reject(new Error("Link did not become active before timeout"));
      }, timeoutMs);
      this.addEventListener("statuschange", onStatusChange);
    });
  }

  // -----------------------------------------------------------------------
  // Factories
  // -----------------------------------------------------------------------

  /**
   * Initiator side: establish a new link to `destination`.
   *
   * Generates fresh ephemeral X25519 + Ed25519 keypairs, builds and sends the
   * LINKREQUEST (dest_type=SINGLE, addressed to the responder's destination
   * hash), derives the link_id from the serialized packet, registers the link
   * with the transport, and transitions to HANDSHAKE. The link becomes ACTIVE
   * once the responder's LRPROOF is validated.
   *
   * @param {import("../core/destination.js").Destination} destination - OUT destination whose identity is the responder's.
   * @param {import("../transport/transport.js").TransportCore} transport
   * @returns {Promise<Link>}
   */
  static async initiate(destination, transport) {
    const destinationHash = destination.destinationHash;
    if (!destinationHash) {
      throw new Error("Link.initiate requires a destination hash");
    }
    // Ephemeral Ed25519 (link proof signing) first — RNS 1.6.0: when the
    // destination announced a link cost, the ephemeral X25519 key is *mined*
    // against `dest_hash ‖ ephemeral_sig_pub` so the link request carries a
    // stamp with zero extra wire bytes (Python `Link.__stamped_keys`).
    const ephemeralEd25519 = await generateEd25519KeyPair();
    const ed25519Pub = await exportPublicKey(ephemeralEd25519.publicKey);

    let ephemeralX25519 = null;
    let x25519Pub = null;
    let stampCost = null;
    if (TransportCore.STAMP_LINK_REQUESTS) {
      stampCost =
        destination.destinationHash &&
        typeof transport.recallLinkCost === "function"
          ? await transport.recallLinkCost(destination.destinationHash)
          : null;
      if (stampCost == null && TransportCore.ALWAYS_STAMP_LINK_REQUESTS) {
        stampCost = TransportCore.LR_COST;
      }
    }
    if (stampCost != null) {
      const material = concatBytes(
        /** @type {Uint8Array} */ (destination.destinationHash),
        ed25519Pub,
      );
      const abort = new AbortController();
      const watchdog = setTimeout(
        () => abort.abort(),
        TransportCore.LINK_STAMP_TIMEOUT * 1000,
      );
      let stamped = null;
      try {
        stamped = await generateStampedKey(material, stampCost, {
          signal: abort.signal,
        });
      } finally {
        clearTimeout(watchdog);
      }
      if (!stamped) {
        log(
          "Link",
          `Link request stamp generation for ${toHex(destinationHash)} failed or timed out`,
          LogLevel.WARNING,
        );
        throw new Error(
          "Link request stamp generation failed or was aborted (Link.STAMP_FAILURE)",
        );
      }
      log(
        "Link",
        `Link request stamped with value ${stamped.value} for ${toHex(destinationHash)}`,
        LogLevel.DEBUG,
      );
      ephemeralX25519 = {
        privateKey: await importRawX25519PrivateKey(stamped.privateKey),
      };
      x25519Pub = stamped.publicKey;
    } else {
      ephemeralX25519 = await generateX25519KeyPair();
      x25519Pub = await exportPublicKey(ephemeralX25519.publicKey);
    }

    // RNS LINK_MTU_DISCOVERY: when enabled and the path to the destination
    // egresses through an interface with a known hardware MTU, signal that
    // MTU in the LINKREQUEST. The responder adopts it and echoes it in the
    // LRPROOF, so both ends upgrade the link above the protocol MTU (Python
    // `Link.__establish` signalling the next-hop HW_MTU). Otherwise the
    // protocol MTU (500) is signalled, as before.
    let signalledMtu = Link.DEFAULT_MTU;
    if (
      TransportCore.LINK_MTU_DISCOVERY &&
      typeof transport.nextHopHwMtu === "function"
    ) {
      const hwMtu = transport.nextHopHwMtu(destinationHash);
      if (hwMtu) {
        log(
          "Link",
          `Signalling link MTU of ${hwMtu} bytes for link to ${toHex(destinationHash)}`,
          LogLevel.DEBUG,
        );
        signalledMtu = hwMtu;
      }
    }

    const signalling = Link.signallingBytes(signalledMtu, Link.MODE_AES256_CBC);

    // LINKREQUEST body: initiator_X25519(32) || initiator_Ed25519(32) || signalling(3)
    const body = new Uint8Array(Link.EC_PUBLIC_KEY_SIZE + Link.SIGNALLING_SIZE);
    body.set(x25519Pub, 0);
    body.set(ed25519Pub, 32);
    body.set(signalling, Link.EC_PUBLIC_KEY_SIZE);

    const packet = new Packet({
      headerType: HeaderType.HEADER_1,
      hops: 0,
      transportType: 0,
      destinationType: DestType.SINGLE,
      packetType: PacketType.LINKREQUEST,
      destinationHash: /** @type {Uint8Array} */ (destination.destinationHash),
      contextByte: ContextType.NONE,
      payload: body,
    });
    packet.raw = packet.serialize();
    const linkId = await linkIdFromLrPacket(packet);

    const link = new Link({
      destination,
      linkId,
      transport,
      initiator: true,
      ephemeralX25519Priv: ephemeralX25519.privateKey,
      ephemeralX25519Pub: x25519Pub,
      ephemeralEd25519Priv: ephemeralEd25519.privateKey,
      mtu: signalledMtu,
      mode: Link.MODE_AES256_CBC,
    });
    transport.addLink(linkId, link);
    link.requestTimeMs = Date.now();
    // §Link.expected_hops: the initiator expects the path length currently in
    // the routing table (null if no path is known yet, or the transport doesn't
    // expose hop queries — e.g. a test mock).
    link.expectedHops =
      destination.destinationHash && typeof transport.hopsTo === "function"
        ? transport.hopsTo(destination.destinationHash)
        : null;
    link.status = LinkStatus.HANDSHAKE;
    link._armEstablishmentTimeout();
    await link._sendRaw(packet);
    return link;
  }

  /**
   * Responder side: accept an incoming LINKREQUEST and complete the handshake
   * up to LRPROOF.
   *
   * Derives the link_id, extracts the initiator's ephemeral keys, derives the
   * session keys, builds and sends the LRPROOF signed with the destination's
   * long-term identity key, registers the link with the transport, and
   * transitions to HANDSHAKE. The link becomes ACTIVE once the initiator's
   * LRRTT arrives.
   *
   * @param {import("../core/destination.js").Destination} destination - IN destination whose identity is this node's.
   * @param {import("../transport/transport.js").TransportCore} transport
   * @param {Packet} requestPacket - The incoming LINKREQUEST (with `raw` populated).
   * @param {import("../interfaces/base.js").Interface | null} [receivingInterface] -
   *   The interface the LINKREQUEST arrived on. Captured as the link's return
   *   path ({@link Link.attachedInterface}), so responder→initiator traffic
   *   flows back over it regardless of the node's default interface. Matches
   *   the reference's `link.attached_interface = packet.receiving_interface`.
   * @returns {Promise<Link|null>} The half-established link, or `null` when
   *   the request was malformed, mirroring the Python reference's
   *   `Link.validate_request`, which rejects any payload size other than
   *   exactly 64 bytes (keys) or 67 bytes (keys and MTU signaling) and
   *   converts every exception during validation into a dropped request.
   */
  static async accept(
    destination,
    transport,
    requestPacket,
    receivingInterface = null,
  ) {
    // §6.1: the LINKREQUEST body is initiator_X25519(32) ‖
    // initiator_Ed25519(32) ‖ optional signalling(3). Any other length is a
    // malformed or hostile request and is dropped before key derivation —
    // short bodies would otherwise surface as raw WebCrypto import errors
    // from `_deriveKeys`, and unsized over-long bodies never occur on the
    // wire (the packet would not fit a single datagram).
    const data = requestPacket.payload;
    if (
      !(data instanceof Uint8Array) ||
      (data.length !== Link.EC_PUBLIC_KEY_SIZE &&
        data.length !== Link.EC_PUBLIC_KEY_SIZE + Link.SIGNALLING_SIZE)
    ) {
      log(
        "Link",
        `Invalid link request payload size of ${data?.length ?? "?"} bytes, dropping request`,
        LogLevel.DEBUG,
      );
      return null;
    }

    const initiatorX25519Pub = data.subarray(0, 32);
    // §6.5: the initiator's ephemeral Ed25519 pub (data[32:64]) signs the link
    // DATA proofs the initiator emits, so the responder needs it to verify them.
    // Copy (.slice) so the key bytes own an ArrayBuffer (crypto.subtle.importKey
    // rejects a SharedArrayBuffer-capable view).
    const initiatorEd25519Pub = data.slice(32, 64);

    // RNS 1.6.0 — link request stamp validation (Python Link.__init__):
    // the stamp material is `dest_hash ‖ initiator_sig_pub` and the stamp
    // itself is the initiator's ephemeral X25519 public key. The value is
    // always recorded; enforcement (LR_STAMPS_ENFORCED) rejects requests
    // below the destination's announced link cost.
    if (!destination.destinationHash) {
      throw new Error("Link.accept requires a destination hash");
    }
    const stampMaterial = concatBytes(
      destination.destinationHash,
      initiatorEd25519Pub,
    );
    const achievedStampValue = await stampValue(
      stampMaterial,
      initiatorX25519Pub,
    );

    // §6.1 MTU/mode signalling (Python validate_request reads the same
    // statics): the transport's inbound clamp (TransportCore routing the
    // LINKREQUEST to a local destination) has already rewritten or stripped
    // the trailer to what the receiving interface can carry, so what is read
    // here is the effective link MTU.
    const mtu = Link.mtuFromLrPacket(requestPacket) ?? Link.DEFAULT_MTU;
    const mode = Link.modeFromLrPacket(requestPacket);

    // Stamp enforcement deliberately sits outside the fail-closed try/catch
    // below: an enforced-cost rejection is a first-class error the caller
    // can distinguish from a malformed request (which is dropped as `null`).
    if (TransportCore.LR_STAMPS_ENFORCED) {
      const requiredCost = destination.getLinkCost();
      if (
        !(await stampValid(initiatorX25519Pub, requiredCost, stampMaterial))
      ) {
        log(
          "Link",
          `Insufficient link request stamp value ${achievedStampValue} (required ${requiredCost}) for ${toHex(destination.destinationHash)} — enforcing, rejecting`,
          LogLevel.WARNING,
        );
        throw new Error(
          `Insufficient link request stamp value ${achievedStampValue}`,
        );
      }
    }

    try {
      const linkId = await linkIdFromLrPacket(requestPacket);

      const ephemeral = await generateX25519KeyPair();
      const responderX25519Pub = await exportPublicKey(ephemeral.publicKey);

      const link = new Link({
        destination,
        linkId,
        transport,
        initiator: false,
        ephemeralX25519Priv: ephemeral.privateKey,
        ephemeralX25519Pub: responderX25519Pub,
        peerX25519Pub: initiatorX25519Pub,
        peerEd25519Pub: initiatorEd25519Pub,
        mtu,
        mode,
      });
      await link._deriveKeys(initiatorX25519Pub);
      link.stampCost = achievedStampValue;
      link.stampStatus = true;
      link.requestTimeMs = Date.now();
      // §Link.expected_hops: the responder records the hop count the LINKREQUEST
      // arrived with.
      link.expectedHops = requestPacket.hops;
      // §Link.attached_interface: the return path is the arrival interface for
      // the link's lifetime — set before _sendLRProof so the proof itself
      // already uses it.
      link.attachedInterface = receivingInterface;
      link.status = LinkStatus.HANDSHAKE;
      transport.addLink(linkId, link);
      link._armEstablishmentTimeout();

      await link._sendLRProof();
      return link;
    } catch (e) {
      // Python validate_request wraps the whole handshake in try/except and
      // drops the request on any failure (a bad ephemeral key — e.g. an
      // all-zero X25519 point fails deriveBits — must not surface as an
      // exception in the `link_request` listener).
      log(
        "Link",
        `Validating incoming link request failed: ${e}`,
        LogLevel.DEBUG,
      );
      return null;
    }
  }

  // -----------------------------------------------------------------------
  // Signalling helpers (matching the Python reference's Link)
  // -----------------------------------------------------------------------

  /**
   * Packs the 3-byte MTU/mode signaling trailer.
   * @param {number} mtu
   * @param {number} mode
   * @returns {Uint8Array}
   */
  static signallingBytes(mtu, mode) {
    const MTU_BYTEMASK = 0x1fffff;
    const MODE_BYTEMASK = 0xe0;
    const signallingValue =
      (mtu & MTU_BYTEMASK) + (((mode << 5) & MODE_BYTEMASK) << 16);
    const buffer = new ArrayBuffer(4);
    const view = new DataView(buffer);
    view.setUint32(0, signallingValue, false); // big-endian
    return new Uint8Array(buffer).subarray(1); // drop top byte -> 3 bytes
  }

  /**
   * Reads the signaled MTU from a LINKREQUEST payload (Python
   * `Link.mtu_from_lr_packet`): `null` when the payload carries no MTU/mode
   * signaling trailer.
   * @param {Packet} packet - The LINKREQUEST packet (payload populated).
   * @returns {number|null}
   */
  static mtuFromLrPacket(packet) {
    const data = packet.payload;
    if (data?.length === Link.EC_PUBLIC_KEY_SIZE + Link.SIGNALLING_SIZE) {
      return (
        (((data[Link.EC_PUBLIC_KEY_SIZE] << 16) +
          (data[Link.EC_PUBLIC_KEY_SIZE + 1] << 8) +
          data[Link.EC_PUBLIC_KEY_SIZE + 2]) &
          0x1fffff) >>>
        0
      );
    }
    return null;
  }

  /**
   * Reads the link mode from a LINKREQUEST payload (Python
   * `Link.mode_from_lr_packet`): the default AES-256-CBC mode when the
   * payload carries no signaling trailer.
   * @param {Packet} packet - The LINKREQUEST packet (payload populated).
   * @returns {number}
   */
  static modeFromLrPacket(packet) {
    const data = packet.payload;
    if (data && data.length > Link.EC_PUBLIC_KEY_SIZE) {
      return (data[Link.EC_PUBLIC_KEY_SIZE] & 0xe0) >> 5;
    }
    return Link.MODE_AES256_CBC;
  }

  /**
   * Responder-side link MTU clamp, matching the Python `Transport.inbound`
   * branch for link requests to local destinations: before the destination
   * (and the Link it accepts) adopts the LINKREQUEST's signaled MTU, it is
   * clamped to what the receiving interface can actually carry: the
   * interface's `hwMtu` when it reports one, and the trailer is stripped
   * entirely when it reports no hardware MTU at all. (Python transport nodes
   * additionally clamp on onward relay hops, but the JS node is leaf-only, so
   * this responder clamp is the single application point.)
   *
   * Mutates `packet.payload` in place (a same-size trailer rewrite when
   * clamping, a trailer strip when the interface has no MTU), matching the
   * reference's `packet.data` rewrite. The link_id is unaffected: it is
   * derived from the header flags plus the 64 key bytes, with any trailer
   * stripped by length either way.
   * @param {Packet} requestPacket - The inbound LINKREQUEST.
   * @param {import("../interfaces/base.js").Interface|null} receivingInterface -
   *   Interface the request arrived on (`null` = no MTU support).
   * @returns {void}
   */
  static clampLrMtu(requestPacket, receivingInterface) {
    const pathMtu = Link.mtuFromLrPacket(requestPacket);
    if (pathMtu == null) return;

    const hwMtu = receivingInterface?.hwMtu;
    if (typeof hwMtu !== "number" || hwMtu <= 0) {
      // Python: `receiving_interface.HW_MTU == None` → drop the signalling
      // so the responder falls back to the protocol MTU. Like the reference's
      // relay branch (`new_raw = new_raw[:-LINK_MTU_SIZE]`), the trailer is
      // removed from the raw wire bytes as well, so the link_id derivation
      // (flags + 64 key bytes, trailer stripped by length) stays identical to
      // the initiator's.
      requestPacket.payload = requestPacket.payload.subarray(
        0,
        Link.EC_PUBLIC_KEY_SIZE,
      );
      if (requestPacket.raw instanceof Uint8Array) {
        requestPacket.raw = requestPacket.raw.subarray(
          0,
          requestPacket.raw.length - Link.SIGNALLING_SIZE,
        );
      }
    } else if (hwMtu < pathMtu) {
      // Python: `nh_mtu < path_mtu` → rewrite the trailer with the clamped
      // MTU, preserving the signalled mode.
      const clamped = Link.signallingBytes(
        hwMtu,
        Link.modeFromLrPacket(requestPacket),
      );
      const body = requestPacket.payload.subarray(0, Link.EC_PUBLIC_KEY_SIZE);
      const rewritten = new Uint8Array(body.length + clamped.length);
      rewritten.set(body);
      rewritten.set(clamped, body.length);
      requestPacket.payload = rewritten;
    }
  }

  // -----------------------------------------------------------------------
  // Session key derivation (LINKS.md §6.4.1)
  // -----------------------------------------------------------------------

  /**
   * Derives the link session keys from the peer's ephemeral X25519 public key.
   *
   *   shared       = X25519(my_ephemeral_priv, peer_ephemeral_pub)
   *   session_key  = HKDF(shared, salt=link_id, info="", L=64)
   *
   * @param {Uint8Array} peerX25519PubBytes
   * @returns {Promise<void>}
   * @private
   */
  async _deriveKeys(peerX25519PubBytes) {
    log("Link", "Deriving session keys");
    const peerPub = await crypto.subtle.importKey(
      "raw",
      /** @type {any} */ (peerX25519PubBytes),
      { name: "X25519" },
      true,
      [],
    );
    const sharedBits = await crypto.subtle.deriveBits(
      { name: "X25519", public: peerPub },
      this.ephemeralX25519Priv,
      256,
    );
    this.derivedKey = await hkdf(
      new Uint8Array(sharedBits),
      this.linkId,
      new Uint8Array(0),
      64,
    );
    this.token = new Token(this.derivedKey);
  }

  // -----------------------------------------------------------------------
  // Sending
  // -----------------------------------------------------------------------

  /**
   * Builds the wire-ready outbound packet for a logical link packet: re-addresses
   * it to `link_id`, Token-encrypts the payload unless it is in the
   * not-encrypted set (§6.7.1), and populates `raw` so the packet hash is
   * computable before transmission.
   *
   * Factored out of {@link send} so the REQUEST path can derive `request_id`
   * from the encrypted packet bytes and register its pending entry BEFORE the
   * packet goes on the wire (avoiding a lost-response race).
   *
   * @param {Packet} packet
   * @returns {Promise<Packet>}
   * @private
   */
  async _prepareOutboundPacket(packet) {
    if (!this.transport) throw new Error("Link transport not available.");

    const unencryptedOnLink = isLinkPacketUnencrypted(
      packet.packetType,
      packet.contextByte,
    );
    const isHandshake =
      packet.packetType === PacketType.LINKREQUEST ||
      (packet.packetType === PacketType.PROOF &&
        packet.contextByte === ContextType.LRPROOF);

    let payload = packet.payload;
    if (!isHandshake && !unencryptedOnLink) {
      if (!this.token)
        throw new Error("Link token not available. Did handshake complete?");
      log(
        "Link",
        `Encrypting ${getEnumName(PacketType, packet.packetType)} (ctx ${getEnumName(ContextType, packet.contextByte)})`,
      );
      payload = await this.token.encrypt(
        /** @type {Uint8Array} */ (packet.payload),
      );
    }

    const outbound = new Packet({
      headerType: packet.headerType ?? HeaderType.HEADER_1,
      hops: packet.hops ?? 0,
      transportType: packet.transportType ?? 0,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      packetType: packet.packetType,
      contextFlag: packet.contextFlag ?? false,
      contextByte: packet.contextByte ?? ContextType.NONE,
      payload,
      transportId: packet.transportId,
    });
    outbound.raw = outbound.serialize();
    return outbound;
  }

  /**
   * Sends a packet on the link. The packet is re-addressed to `link_id` and
   * Token-encrypted unless it is in the not-encrypted set (§6.7.1). Returns the
   * wire-ready outbound packet.
   *
   * @param {Packet} packet
   * @returns {Promise<Packet>}
   */
  async send(packet) {
    const outbound = await this._prepareOutboundPacket(packet);
    // §6.5: track CTX_NONE DATA BEFORE sending so a proof that returns
    // immediately (loopback / synchronous mock transports) can resolve it —
    // computing the hash here also populates outbound.raw.
    let pendingProofKey = null;
    if (
      outbound.packetType === PacketType.DATA &&
      outbound.contextByte === ContextType.NONE
    ) {
      const hash = await outbound.getHash();
      pendingProofKey = toHex(hash);
      this._pendingLinkProofs.set(pendingProofKey, hash);
    }

    try {
      await this.transport.sendPacket(outbound);
    } catch (err) {
      // The packet never left, so its PROOF can never arrive: a pending
      // entry left behind here would leak until the link closes.
      if (pendingProofKey !== null) {
        this._pendingLinkProofs.delete(pendingProofKey);
      }
      throw err;
    }
    return outbound;
  }

  /**
   * Sends an already-built packet without re-addressing/encrypting. Used for
   * the LINKREQUEST (addressed to the responder's destination hash, not link_id).
   * @param {Packet} packet
   * @private
   */
  async _sendRaw(packet) {
    await this.transport.sendPacket(packet);
  }

  // -----------------------------------------------------------------------
  // LRPROOF (responder → initiator), LINKS.md §6.2
  // -----------------------------------------------------------------------

  /**
   * Responder: builds and sends the LRPROOF.
   *
   *   signed_data = link_id || responder_X25519 || responder_Ed25519 || signaling
   *   proof_data  = signature(64) || responder_X25519(32) || signaling(3)
   *
   * Signed with the destination's long-term identity key.
   * @private
   */
  async _sendLRProof() {
    if (!this.destination?.identity) {
      throw new Error("Responder LRPROOF requires a destination identity.");
    }
    if (!this.ephemeralX25519Pub) {
      throw new Error(
        "Responder LRPROOF requires an ephemeral X25519 public key.",
      );
    }
    const signalling = Link.signallingBytes(this.mtu, this.mode);
    const responderX25519Pub = this.ephemeralX25519Pub;
    const responderEd25519Pub = (
      await this.destination.identity.getPublicKey()
    ).subarray(32, 64);

    const signedData = new Uint8Array(
      this.linkId.length +
        responderX25519Pub.length +
        responderEd25519Pub.length +
        signalling.length,
    );
    signedData.set(this.linkId, 0);
    signedData.set(responderX25519Pub, this.linkId.length);
    signedData.set(
      responderEd25519Pub,
      this.linkId.length + responderX25519Pub.length,
    );
    signedData.set(
      signalling,
      this.linkId.length +
        responderX25519Pub.length +
        responderEd25519Pub.length,
    );

    const signature = await this.destination.identity.sign(signedData);

    const proofPayload = new Uint8Array(
      signature.length + responderX25519Pub.length + signalling.length,
    );
    proofPayload.set(signature, 0);
    proofPayload.set(responderX25519Pub, signature.length);
    proofPayload.set(signalling, signature.length + responderX25519Pub.length);

    const proofPacket = new Packet({
      packetType: PacketType.PROOF,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.LRPROOF,
      payload: proofPayload,
    });
    // LRPROOF rides the wire unencrypted, addressed to link_id.
    await this.transport.sendPacket(proofPacket);
  }

  // -----------------------------------------------------------------------
  // LRPROOF validation (initiator side), LINKS.md §6.2
  // -----------------------------------------------------------------------

  /**
   * Initiator: validate the responder's LRPROOF, derive session keys, send
   * LRRTT, and transition to ACTIVE.
   * @param {Packet} packet
   * @param {import("../interfaces/base.js").Interface | null} [receivingInterface] -
   *   Interface the LRPROOF arrived on, captured as {@link Link.attachedInterface}
   *   once validated (reference `Link.py` sets `attached_interface` at proof
   *   validation), so initiator→responder traffic returns over it.
   * @private
   */
  async _handleLRPROOF(packet, receivingInterface = null) {
    if (!this.destination?.identity) {
      throw new Error(
        "Initiator LRPROOF validation requires the responder identity.",
      );
    }
    const data = packet.payload;

    /** @type {Uint8Array} */
    let signalling = new Uint8Array(0);
    let confirmedMtu = this.mtu;
    if (data.length === 64 + 32 + Link.SIGNALLING_SIZE) {
      signalling = data.subarray(64 + 32);
      confirmedMtu =
        (((signalling[0] << 16) + (signalling[1] << 8) + signalling[2]) &
          0x1fffff) >>>
        0;
      const mode = (signalling[0] & 0xe0) >> 5;
      if (mode !== this.mode) {
        throw new TypeError(
          `Invalid link mode ${mode} in LRPROOF (expected ${this.mode})`,
        );
      }
    } else if (data.length !== 64 + 32) {
      throw new Error(`Invalid LRPROOF body length ${data.length}`);
    }

    const signature = data.subarray(0, 64);
    const responderX25519Pub = data.subarray(64, 96);

    // signed_data = link_id || responder_X25519 || responder_Ed25519 || [signalling]
    // The responder's long-term Ed25519 pub is known from the prior announce
    // (destination.identity).
    const responderEd25519Pub = (
      await this.destination.identity.getPublicKey()
    ).subarray(32, 64);

    const signedData = new Uint8Array(
      this.linkId.length +
        responderX25519Pub.length +
        responderEd25519Pub.length +
        signalling.length,
    );
    signedData.set(this.linkId, 0);
    signedData.set(responderX25519Pub, this.linkId.length);
    signedData.set(
      responderEd25519Pub,
      this.linkId.length + responderX25519Pub.length,
    );
    signedData.set(
      signalling,
      this.linkId.length +
        responderX25519Pub.length +
        responderEd25519Pub.length,
    );

    const valid = await this.destination.identity.validate(
      signature,
      signedData,
    );
    if (!valid) {
      throw new Error("LRPROOF signature verification failed.");
    }

    // §Link path-rebalancing at the terminus: if
    // the LRPROOF traversed a different hop count than the link expected, the
    // real path has diverged from the routing-table estimate. Correct the
    // estimate so future timeout/route math (`hopsTo`, `establishmentTimeout`)
    // reflects reality. The signature is already verified above, so (unlike
    // upstream's Transport-side check) no re-validation is needed here.
    if (
      Link.ALLOW_LINK_PATH_REBALANCE &&
      this._status !== LinkStatus.ACTIVE &&
      packet.hops !== this.expectedHops
    ) {
      this.rebalanced = Date.now();
      this.expectedHops = packet.hops;
      const destHash = /** @type {Uint8Array | undefined} */ (
        this.destination?.destinationHash
      );
      if (destHash) this.transport?.setPathHops?.(destHash, packet.hops);
    }

    this.peerX25519Pub = responderX25519Pub;
    await this._deriveKeys(responderX25519Pub);
    this.mtu = confirmedMtu;
    this.rtt = (Date.now() - this.requestTimeMs) / 1000;
    this._updateKeepalive();

    // §Link.attached_interface: pin the return path to the interface the
    // LRPROOF arrived on, before LRRTT goes out over it.
    if (receivingInterface) this.attachedInterface = receivingInterface;

    await this._sendLRRTT();

    this.status = LinkStatus.ACTIVE;
    this.dispatchEvent(
      new CustomEvent("established", { detail: { link: this.linkId } }),
    );
  }

  // -----------------------------------------------------------------------
  // LRRTT (initiator → responder), LINKS.md §6.4.2
  // -----------------------------------------------------------------------

  /**
   * Initiator: send the RTT packet. Body is `umsgpack.packb(rtt_seconds)` (a
   * 9-byte msgpack float64), Token-encrypted with the link session key.
   * @private
   */
  async _sendLRRTT() {
    const body = MicroMsgPack.encode(this.rtt);
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.LRRTT,
      payload: body,
    });
    await this.send(packet);
  }

  /**
   * Responder: process the initiator's LRRTT, settle RTT, transition to ACTIVE
   * (matching the Python reference's Link). This is the only path that fires `established` on
   * the responder side.
   * @param {Packet} packet
   * @private
   */
  async _handleLRRTT(packet) {
    // packet.payload is already decrypted by _processPacket.
    let reportedRtt;
    try {
      reportedRtt = MicroMsgPack.decode(
        /** @type {Uint8Array} */ (packet.payload),
      );
    } catch (err) {
      log(
        "Link",
        `Error occurred while processing RTT packet, tearing down link. The contained exception was: ${err}`,
        LogLevel.ERROR,
      );
      await this.teardown();
      return;
    }
    // A msgpack float can carry NaN/Infinity. `Math.max` propagates NaN into
    // `keepaliveInterval`/`staleTime`, which silently disables the staleness
    // watchdog (NaN comparisons are always false) — and a NaN request timeout
    // arms `setTimeout` with an immediate fire. The Python reference is
    // immune by accident (`max(measured, nan)` returns `measured`) and
    // clamps via `__update_keepalive`; treat a non-finite or negative value
    // like a decode failure.
    if (
      typeof reportedRtt !== "number" ||
      !Number.isFinite(reportedRtt) ||
      reportedRtt < 0
    ) {
      log(
        "Link",
        `Invalid reported RTT (${reportedRtt}), tearing down link`,
        LogLevel.ERROR,
      );
      await this.teardown();
      return;
    }
    const measuredRtt = (Date.now() - this.requestTimeMs) / 1000;
    this.rtt = Math.max(measuredRtt, reportedRtt);
    this._updateKeepalive();

    this.status = LinkStatus.ACTIVE;
    this.dispatchEvent(
      new CustomEvent("established", { detail: { link: this.linkId } }),
    );
  }

  // -----------------------------------------------------------------------
  // Regular link DATA proofs (LINKS.md §6.5)
  // -----------------------------------------------------------------------

  /**
   * Returns the Ed25519 private key used to sign link DATA proofs.
   * Responder signs with its long-term identity key, and the initiator signs with its
   * fresh ephemeral Ed25519 key (LINKS.md §6.5.1).
   * @returns {Promise<CryptoKey>}
   * @private
   */
  async _linkSigningKey() {
    if (this.initiator) {
      if (!this.ephemeralEd25519Priv) {
        throw new Error("Initiator link has no ephemeral Ed25519 signing key.");
      }
      return this.ephemeralEd25519Priv;
    }
    if (!this.destination?.identity?.ed25519Priv) {
      throw new Error("Responder link has no identity signing key.");
    }
    return this.destination.identity.ed25519Priv;
  }

  /**
   * Emits the 96-byte explicit-form PROOF for a DATA packet we just received.
   *   proof_data = packet_hash(32) || signature(64)
   * Addressed to link_id, unencrypted. Always explicit on links (§6.5.2).
   * @param {Packet} packet
   * @private
   */
  async _provePacket(packet) {
    const packetHash = await packet.getHash();
    const signingKey = await this._linkSigningKey();
    const signature = new Uint8Array(
      await crypto.subtle.sign(
        "Ed25519",
        signingKey,
        /** @type {any} */ (packetHash),
      ),
    );

    const proofPayload = new Uint8Array(96);
    proofPayload.set(packetHash, 0);
    proofPayload.set(signature, 32);

    const proofPacket = new Packet({
      packetType: PacketType.PROOF,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.NONE,
      payload: proofPayload,
    });
    // Link PROOFs are unencrypted.
    await this.transport.sendPacket(proofPacket);
  }

  /**
   * Validates an inbound link DATA proof (§6.5) and resolves the matching
   * outbound packet.
   *
   * Link proofs are **always explicit** (96 B: `packet_hash(32) ||
   * signature(64)`), addressed to `link_id`, `context = NONE`. The signature is
   * verified with the peer's link-proof signing public key: the responder's
   * long-term identity key (initiator side) or the initiator's ephemeral
   * Ed25519 pub (responder side). On success the tracked packet is cleared and
   * a `proof` event dispatched, and bad signatures and lengths are dropped.
   *
   * @param {import("../core/packet.js").Packet} packet
   * @private
   */
  async _handleLinkProof(packet) {
    if (packet.payload.length !== 96) {
      log(
        "Link",
        `Dropping link proof with bad length ${packet.payload.length} (expected 96)`,
        LogLevel.DEBUG,
      );
      return;
    }
    const packetHash = packet.payload.slice(0, 32);
    const signature = packet.payload.slice(32, 96);
    const hashHex = toHex(packetHash);

    const verified = await this._verifyLinkProof(signature, packetHash);
    if (!verified) {
      log(
        "Link",
        `Link proof signature invalid for ${hashHex}`,
        LogLevel.WARNING,
      );
      return;
    }

    const wasPending = this._pendingLinkProofs.delete(hashHex);
    log(
      "Link",
      `Link proof validated for ${hashHex}${wasPending ? " — receipt resolved" : " (no tracked packet)"}`,
      LogLevel.DEBUG,
    );
    this.dispatchEvent(
      new CustomEvent("proof", {
        detail: { packetHash, verified: true, packet },
      }),
    );
  }

  /**
   * Verifies a link-proof Ed25519 signature over `packetHash` using the peer's
   * signing public key.
   *
   * - Initiator verifies with the responder's long-term identity key
   *   (`destination.identity`), which signed the proof.
   * - Responder verifies with the initiator's ephemeral Ed25519 pub, captured
   *   from the LINKREQUEST body (§6.5: "the link's ephemeral Ed25519 keypair
   *   on the initiator side").
   *
   * @param {Uint8Array} signature
   * @param {Uint8Array} packetHash
   * @returns {Promise<boolean>}
   * @private
   */
  async _verifyLinkProof(signature, packetHash) {
    if (this.initiator) {
      const identity = this.destination?.identity;
      if (!identity) return false;
      return identity.validate(signature, packetHash);
    }
    if (!this.peerEd25519Pub) return false;
    if (!this._peerEd25519Key) {
      this._peerEd25519Key = await crypto.subtle.importKey(
        "raw",
        /** @type {any} */ (this.peerEd25519Pub),
        { name: "Ed25519" },
        false,
        ["verify"],
      );
    }
    return await crypto.subtle.verify(
      "Ed25519",
      this._peerEd25519Key,
      /** @type {any} */ (signature),
      /** @type {any} */ (packetHash),
    );
  }

  // -----------------------------------------------------------------------
  // KEEPALIVE (LINKS.md §6.7.1)
  // -----------------------------------------------------------------------

  /**
   * Sends a KEEPALIVE packet. Ping body is 0xFF, pong is 0xFE. KEEPALIVE bodies
   * are NOT Token-encrypted (§6.7.1).
   * @param {boolean} isPing
   * @private
   */
  async _sendKeepalive(isPing) {
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.KEEPALIVE,
      payload: new Uint8Array([isPing ? 0xff : 0xfe]),
    });
    // KEEPALIVE is unencrypted — bypass Link.send's token requirement.
    await this.transport.sendPacket(packet);
  }

  // -----------------------------------------------------------------------
  // Teardown (LINKS.md §6.7.3)
  // -----------------------------------------------------------------------

  /**
   * Builds and sends the LINKCLOSE packet (encrypted body = link_id), without
   * touching the status. Shared by the graceful {@link Link#teardown} and
   * the watchdog's stale teardown.
   * @returns {Promise<void>}
   * @private
   */
  async _sendLinkClose() {
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.LINKCLOSE,
      payload: this.linkId,
    });
    await this.send(packet);
  }

  /**
   * Cleanly tears down the link by sending a LINKCLOSE whose encrypted body is
   * the link_id, then transitioning to CLOSED locally.
   */
  async teardown() {
    if (this.status === LinkStatus.CLOSED) return;
    // Best-effort close: the LINKCLOSE is advisory (the peer also learns from
    // its own watchdog when the path is dead), so a failed close-send must not
    // reject teardown() itself — fire-and-forget callers (LXMF peer teardown,
    // channel timeout) would otherwise leak an unhandled rejection and crash
    // the process, which is precisely what happens when dead links are being
    // cleaned up.
    try {
      await this._sendLinkClose();
    } catch (err) {
      log("Link", `Teardown close send failed: ${err}`, LogLevel.WARNING);
    }
    this.teardownReason = this.initiator
      ? LinkTeardownReason.INITIATOR_CLOSED
      : LinkTeardownReason.DESTINATION_CLOSED;
    this.status = LinkStatus.CLOSED;
    this.dispatchEvent(
      new CustomEvent("close", { detail: { link: this.linkId } }),
    );
  }

  /**
   * Receiver side of LINKCLOSE: decrypt, verify body equals link_id, close.
   * @param {Packet} packet
   * @private
   */
  async _handleLinkClose(packet) {
    // packet.payload is already decrypted by _processPacket; the sole auth
    // check is plaintext == link_id.
    const plaintext = /** @type {Uint8Array} */ (packet.payload);
    if (plaintext.length !== this.linkId.length) return;
    let diff = 0;
    for (let i = 0; i < plaintext.length; i++)
      diff |= plaintext[i] ^ this.linkId[i];
    if (diff !== 0) return; // auth check failed; ignore
    this.teardownReason = this.initiator
      ? LinkTeardownReason.DESTINATION_CLOSED
      : LinkTeardownReason.INITIATOR_CLOSED;
    this.status = LinkStatus.CLOSED;
    this.dispatchEvent(
      new CustomEvent("close", { detail: { link: this.linkId } }),
    );
  }

  // -----------------------------------------------------------------------
  // LINKIDENTIFY (LINKS.md §6.7.6)
  // -----------------------------------------------------------------------

  /**
   * Initiator: prove which long-term identity owns this link to the responder.
   *
   * Must be called AFTER the link is ACTIVE and BEFORE sending any application
   * DATA. This is load-bearing for Python-LXMF interop: the Python LXMRouter
   * does not install its link-data listener until it has processed
   * LINKIDENTIFY, so a DATA/RESOURCE sent before LINKIDENTIFY is silently
   * dropped on the Python side. Wire body (link-encrypted):
   *
   *   public_key(64) || signature(64)
   *
   * where `signature = identity.sign(link_id || public_key)`, matching the
   * Python reference.
   *
   * @param {import("../core/identity.js").Identity} identity - The initiator's long-term identity.
   */
  async identify(identity) {
    if (!this.initiator || this.status !== LinkStatus.ACTIVE) {
      throw new Error(
        "identify() can only be called by an ACTIVE initiator link.",
      );
    }
    const publicKey = await identity.getPublicKey();
    const signedData = new Uint8Array(this.linkId.length + publicKey.length);
    signedData.set(this.linkId, 0);
    signedData.set(publicKey, this.linkId.length);
    const signature = await identity.sign(signedData);

    const payload = new Uint8Array(publicKey.length + signature.length);
    payload.set(publicKey, 0);
    payload.set(signature, publicKey.length);

    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.LINKIDENTIFY,
      payload,
    });
    await this.send(packet);
  }

  /**
   * Responder: verify an initiator's LINKIDENTIFY and record the remote identity.
   *
   * Body = public_key(64) || signature(64), where signature is over
   * `link_id || public_key`. The whole packet is link-encrypted.
   * @param {Packet} packet
   * @private
   */
  async _handleIdentify(packet) {
    // packet.payload is already decrypted by _processPacket.
    const plaintext = /** @type {Uint8Array} */ (packet.payload);
    if (plaintext.length !== 128) return;
    const publicKey = plaintext.subarray(0, 64);
    const signature = plaintext.subarray(64, 128);

    const signedData = new Uint8Array(this.linkId.length + publicKey.length);
    signedData.set(this.linkId, 0);
    signedData.set(publicKey, this.linkId.length);

    const peerIdentity = await Identity.fromPublicKey(publicKey);
    const valid = await peerIdentity.validate(signature, signedData);
    if (!valid) return;

    this.remoteIdentity = peerIdentity;
    this.dispatchEvent(
      new CustomEvent("identify", {
        detail: { identity: peerIdentity, link: this.linkId },
      }),
    );
  }

  // -----------------------------------------------------------------------
  // REQUEST / RESPONSE (PROTOCOL-SPEC.md §11)
  // -----------------------------------------------------------------------

  /**
   * Initiator: send a REQUEST over the link and await the RESPONSE
   * (PROTOCOL-SPEC.md §11.1, §11.5).
   *
   * Packs the msgpack envelope `[timestamp, path_hash, data]` (single pack,
   * `data` is encoded directly and NOT pre-msgpacked), dispatches by size, and
   * returns a Promise that resolves with the response value when the server's
   * matching RESPONSE arrives.
   *
   * For a single-packet REQUEST the `request_id` the server echoes back is
   * `SHA-256(packet.get_hashable_part())[:16]`, the truncated hash of the
   * *encrypted wire packet*, computed identically on both sides. It is NOT
   * random and NOT a hash of the plaintext envelope.
   *
   * @param {string} path - Opaque path token (for example `"/page/index.mu"`).
   * @param {any} [data=null] - Application value for envelope element [2]
   *   (`null` for plain GETs, an object for NomadNet form posts, an array for
   *   LXMF `/get` rounds, a `Uint8Array` for opaque blobs, and more). Passed to msgpack
   *   directly. Do NOT pre-pack it.
   * @param {object} [options]
   * @param {number} [options.timeout] - Response timeout in ms (defaults to
   *   `rtt * TRAFFIC_TIMEOUT_FACTOR + RESPONSE_MAX_GRACE_TIME_SECS * 1.125`).
   * @param {(metadata: any) => void} [options.onMetadata] - Called with the
   *   decoded response metadata when the responder answers with a
   *   metadata-carrying Resource (§10.4 `x` flag). Invoked before the
   *   returned Promise resolves, so callers observe it as soon as the
   *   response is available.
   * @param {(info: { direction: "request"|"response", loaded: number, total: number, segmentIndex: number, segmentTotal: number }) => void} [options.onProgress]
   *   - Transfer progress for Resource-backed request/response bodies
   *   - `direction` tells whether the bytes flow away from (request
   *     upload) or towards (response download) the caller. `loaded` /
   *     `total` are approximate logical byte counts for the current
   *     segment, and `segmentIndex` and `segmentTotal` let callers aggregate
   *     split transfers.
   * @returns {Promise<any>} The decoded RESPONSE value.
   */
  async request(path, data = null, options = {}) {
    if (this.status !== LinkStatus.ACTIVE) {
      throw new Error("Link must be ACTIVE to issue a REQUEST.");
    }

    const pathHash = await Identity.truncatedHash(
      new TextEncoder().encode(path),
    );
    const envelope = [Date.now() / 1000, pathHash, data];
    const packedRequest = MicroMsgPack.encode(envelope);

    const timeout = options.timeout ?? this._defaultRequestTimeoutMs();

    if (packedRequest.length > this.mdu) {
      // §11.1: oversized REQUEST via the §10 Resource pipeline. For the
      // Resource path the request_id is the truncated SHA-256 of the plaintext
      // `packed_request` (NOT a packet hash) and is carried in the adv `q`
      // field; the responder echoes it back so the pending entry matches.
      const requestId = await Identity.truncatedHash(packedRequest);
      const requestIdHex = toHex(requestId);
      const { promise: responsePromise, entry } = this._registerPendingRequest(
        requestIdHex,
        path,
        timeout,
        options.onMetadata,
        options.onProgress,
      );
      const resource = new Resource({
        data: packedRequest,
        link: this,
        isRequest: true,
        requestId,
        bz2: this.bz2,
      });
      if (options.onProgress) {
        // Upload progress: unique parts of the request resource delivered
        // so far, as an approximate byte position over the logical size.
        resource.addEventListener("progress", (/** @type {any} */ e) => {
          const { sent, total } = e.detail;
          const size = resource.uncompressedSize;
          options.onProgress?.({
            direction: "request",
            loaded: total ? Math.round((sent / total) * size) : 0,
            total: size,
            segmentIndex: resource.segmentIndex,
            segmentTotal: resource.totalSegments,
          });
        });
      }
      try {
        // Race the advertisement against entry settlement: if the link tears
        // down (or the response timeout fires) while the transmit is still in
        // flight, the entry settles and the caller gets the real failure
        // instead of waiting on a transmit that may never complete.
        await Promise.race([resource.advertise(), entry.settledSignal]);
      } catch (err) {
        // The caller never receives `responsePromise` (request() rethrows), so
        // a rejection here would be unhandled and crash the process. Clean the
        // pending entry up instead. (A settled entry resolves — never rejects
        // — so a rejection here is always the transmit's own.)
        this._discardPendingRequest(requestIdHex);
        throw err;
      }
      if (entry.settledQuietly) {
        // The entry was settled while the transmit was in flight and nobody
        // held the promise (link teardown or response timeout). Surface the
        // recorded reason to the caller instead of a bogus resolved value.
        throw /** @type {Error} */ (entry.settleError);
      }
      entry.handedOut = true;
      return responsePromise;
    }

    const reqPacket = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.REQUEST,
      payload: packedRequest,
    });
    const outbound = await this._prepareOutboundPacket(reqPacket);
    // §11.1: request_id is the truncated hash of the REQUEST packet's
    // hashable wire bytes (`(raw[0] & 0x0F) || raw[2:]` for HEADER_1). Computed
    // on the encrypted form because that's what the server receives & hashes.
    const requestId = await Identity.truncatedHash(outbound.getHashablePart());
    const requestIdHex = toHex(requestId);
    const { promise: responsePromise, entry } = this._registerPendingRequest(
      requestIdHex,
      path,
      timeout,
      options.onMetadata,
      options.onProgress,
    );
    try {
      // Race the transmit against entry settlement (see the Resource path
      // above): a link teardown or response timeout while the transmit is in
      // flight must reach the caller instead of hanging on the transmit.
      await Promise.race([
        this.transport.sendPacket(outbound),
        entry.settledSignal,
      ]);
    } catch (err) {
      // The caller never receives `responsePromise` (request() rethrows), so a
      // rejection here would be unhandled and crash the process. Clean the
      // pending entry up instead. (A settled entry resolves — never rejects —
      // so a rejection here is always the transmit's own.)
      this._discardPendingRequest(requestIdHex);
      throw err;
    }
    if (entry.settledQuietly) {
      throw /** @type {Error} */ (entry.settleError);
    }
    entry.handedOut = true;
    return responsePromise;
  }

  /**
   * Registers a pending REQUEST entry keyed by hex request_id and returns the
   * response promise the caller awaits plus the entry itself. Registered
   * BEFORE transmit so a same-tick (loopback) response still finds its entry.
   *
   * The caller must set `entry.handedOut = true` once it returns `promise` to
   * its caller. Until then the entry is settled quietly instead of rejected
   * (see `_failPendingRequest`) so no rejection is ever created without a
   * holder.
   * @param {string} requestIdHex
   * @param {string} path
   * @param {number} timeoutMs
   * @param {(metadata: any) => void} [onMetadata]
   * @param {(info: any) => void} [onProgress]
   * @returns {{ promise: Promise<any>, entry: {resolve: Function, reject: Function, onMetadata: ((metadata: any) => void)|undefined, onProgress: ((info: any) => void)|undefined, timer: ReturnType<typeof setTimeout>, handedOut: boolean, settledQuietly: boolean, settleError: Error|null, settledSignal: Promise<undefined>, signalSettled: ((value: undefined) => void)|undefined}}}
   * @private
   */
  _registerPendingRequest(
    requestIdHex,
    path,
    timeoutMs,
    onMetadata,
    onProgress,
  ) {
    /** @type {(value: any) => void} */
    let entryResolve = () => {};
    /** @type {(err: any) => void} */
    let entryReject = () => {};
    const promise = new Promise((resolve, reject) => {
      entryResolve = resolve;
      entryReject = reject;
    });
    /** @type {(value: undefined) => void} */
    let signalSettled = () => {};
    const settledSignal = new Promise((resolve) => {
      signalSettled = resolve;
    });
    const entry = {
      resolve: entryResolve,
      reject: entryReject,
      onMetadata,
      onProgress,
      handedOut: false,
      settledQuietly: false,
      settleError: null,
      settledSignal,
      signalSettled,
      timer: setTimeout(() => {
        const timeoutError = new Error(
          `REQUEST to ${path} timed out after ${timeoutMs}ms`,
        );
        this._failPendingRequest(requestIdHex, timeoutError);
      }, timeoutMs),
    };
    this.pendingRequests.set(requestIdHex, entry);
    return { promise, entry };
  }

  /**
   * Settles and removes a pending REQUEST entry with an error.
   *
   * When the response promise has been handed out to a caller, it is rejected
   * with `error` (the caller observes the failure). When it has not, the
   * `request()` call is still awaiting the transmit, so nobody holds the promise.
   * Rejecting it would surface as an unhandled rejection and crash the
   * process under Node's default `--unhandled-rejections=throw`. The entry is
   * then settled quietly instead, and `error` is recorded so `request()` can
   * rethrow it to the caller once the transmit settles.
   * @param {string} requestIdHex
   * @param {Error} error
   * @returns {void}
   * @private
   */
  _failPendingRequest(requestIdHex, error) {
    const entry = this.pendingRequests.get(requestIdHex);
    if (!entry) return; // already settled
    clearTimeout(entry.timer);
    this.pendingRequests.delete(requestIdHex);
    // §11.5: a failed/timed-out REQUEST may have an oversized RESPONSE
    // transfer in flight on this link — cancel it now. Its received parts
    // would otherwise stay registered until the link closed, and a link whose
    // peer keeps answering keepalives never closes; every retried sync cycle
    // would accumulate another half-received response (up to the transfer
    // cap) on the same long-lived link. Receiver cancels are local-only
    // (§10.9).
    for (const resource of [...this.incomingResources.values()]) {
      if (
        resource.isResponse &&
        resource.requestId &&
        toHex(resource.requestId) === requestIdHex
      ) {
        resource.cancel().catch(() => {});
      }
    }
    entry.signalSettled?.(undefined);
    if (entry.handedOut) {
      entry.reject(error);
    } else {
      entry.settledQuietly = true;
      entry.settleError = error;
      entry.resolve(undefined);
    }
  }

  /**
   * Removes a pending REQUEST entry after a synchronous `request()` failure
   * (for example the transport refusing to send because the link is gone). The entry
   * was registered before transmit, so a same-tick loopback response finds it.
   * If the transmit itself throws, the caller gets the thrown error and never
   * sees `responsePromise`, so the entry's timeout timer would later reject a
   * promise nobody holds, an unhandled rejection that crashes the process
   * (Node's default `--unhandled-rejections=throw`). The promise is settled
   * with `undefined` (never observed) rather than rejected for that reason.
   * @param {string} requestIdHex
   * @returns {void}
   * @private
   */
  _discardPendingRequest(requestIdHex) {
    const entry = this.pendingRequests.get(requestIdHex);
    if (!entry) return; // already settled (e.g. loopback response)
    clearTimeout(entry.timer);
    this.pendingRequests.delete(requestIdHex);
    entry.signalSettled?.(undefined);
    entry.resolve(undefined);
  }

  /**
   * Default REQUEST response timeout (PROTOCOL-SPEC.md §11.5):
   * `rtt * traffic_timeout_factor + RESPONSE_MAX_GRACE_TIME_SECS * 1.125`.
   * @returns {number} milliseconds.
   * @private
   */
  _defaultRequestTimeoutMs() {
    return (
      (this.rtt * Link.TRAFFIC_TIMEOUT_FACTOR +
        Link.RESPONSE_MAX_GRACE_TIME_SECS * Link.RESPONSE_GRACE_FACTOR) *
      1000
    );
  }

  /**
   * Responder: dispatch an inbound REQUEST to the registered handler and send
   * the RESPONSE (PROTOCOL-SPEC.md §11.2).
   *
   * `originalPacket` is the as-received (still-encrypted-raw) packet used to
   * compute the request_id, and `decrypted` carries the decoded plaintext payload.
   *
   * @param {Packet} originalPacket
   * @param {Packet} decrypted
   * @private
   */
  async _handleRequest(originalPacket, decrypted) {
    const requestId = await Identity.truncatedHash(
      originalPacket.getHashablePart(),
    );

    let decoded;
    try {
      decoded = MicroMsgPack.decode(
        /** @type {Uint8Array} */ (decrypted.payload),
      );
    } catch (err) {
      log("Link", `Dropping malformed REQUEST: ${err}`, LogLevel.WARNING);
      return;
    }
    if (!Array.isArray(decoded) || decoded.length < 3) {
      log("Link", `Dropping REQUEST with bad envelope shape`, LogLevel.WARNING);
      return;
    }
    const [requestTime, pathHash, data] = decoded;
    if (!(pathHash instanceof Uint8Array) || pathHash.length !== 16) {
      log("Link", `Dropping REQUEST with bad path_hash`, LogLevel.WARNING);
      return;
    }
    await this._dispatchRequest(pathHash, data, requestId, requestTime);
  }

  /**
   * Responder: dispatch a §11.1 REQUEST whose body arrived via a §10 Resource
   * transfer. The assembled `resource.data` is the same `[time, path_hash,
   * data]` msgpack envelope; the `request_id` is carried in the Resource
   * advertisement's `q` field (the plaintext-hash form, §11.1).
   * @param {import("../core/resource.js").Resource} resource
   * @returns {Promise<void>}
   * @private
   */
  async _handleResourceRequest(resource) {
    let decoded;
    try {
      decoded = MicroMsgPack.decode(/** @type {Uint8Array} */ (resource.data));
    } catch (err) {
      log(
        "Link",
        `Dropping malformed Resource REQUEST: ${err}`,
        LogLevel.WARNING,
      );
      return;
    }
    if (!Array.isArray(decoded) || decoded.length < 3) {
      log(
        "Link",
        `Dropping Resource REQUEST with bad envelope shape`,
        LogLevel.WARNING,
      );
      return;
    }
    const [requestTime, pathHash, data] = decoded;
    if (!(pathHash instanceof Uint8Array) || pathHash.length !== 16) {
      log(
        "Link",
        `Dropping Resource REQUEST with bad path_hash`,
        LogLevel.WARNING,
      );
      return;
    }
    await this._dispatchRequest(
      pathHash,
      data,
      /** @type {Uint8Array} */ (resource.requestId),
      requestTime,
    );
  }

  /**
   * Shared REQUEST dispatch: handler lookup, authorization, generator
   * invocation, and RESPONSE send. Used by both the single-packet and
   * Resource-backed REQUEST paths.
   * @param {Uint8Array} pathHash
   * @param {any} data
   * @param {Uint8Array} requestId
   * @param {number} requestTime
   * @returns {Promise<void>}
   * @private
   */
  async _dispatchRequest(pathHash, data, requestId, requestTime) {
    const handler = this.destination?.requestHandlers?.get(toHex(pathHash));
    if (!handler) {
      log(
        "Link",
        `No handler for REQUEST path hash ${toHex(pathHash)}`,
        LogLevel.DEBUG,
      );
      return;
    }
    if (!this._authorizeRequest(handler)) {
      log(
        "Link",
        `Rejecting REQUEST to ${handler.path} (allow mode ${handler.allow})`,
        LogLevel.DEBUG,
      );
      return;
    }

    let response;
    try {
      response = await handler.responseGenerator(
        handler.path,
        data,
        requestId,
        this.remoteIdentity ?? null,
        requestTime,
        // The link the REQUEST arrived on (Python's link_id) — lets
        // destination-scoped services mark the link, e.g. an LXMF
        // propagation node flagging a peer-sync transfer for its
        // inbound-sync admission count.
        this,
      );
    } catch (err) {
      log(
        "Link",
        `REQUEST handler for ${handler.path} threw: ${err}`,
        LogLevel.ERROR,
      );
      return;
    }
    // A generator returning null/undefined suppresses the response.
    if (response === null || response === undefined) return;

    // File-with-metadata responses (§10.4 `x` flag) always use the Resource
    // pipeline — even when small — matching how the reference
    // implementation transfers file-with-metadata replies. Without metadata
    // the raw-payload form has no meaning on the wire (the receiving side
    // would expect a msgpack envelope), so such responses take the ordinary
    // envelope path with their payload as the value.
    if (
      response instanceof ResourceResponse &&
      response.metadata !== undefined
    ) {
      const resource = new Resource({
        data: response.data,
        metadata: response.metadata,
        link: this,
        isResponse: true,
        requestId,
        bz2: this.bz2,
        autoCompress: handler.autoCompress,
      });
      await resource.advertise();
      return;
    }

    const value =
      response instanceof ResourceResponse ? response.data : response;
    await this._sendResponse(value, requestId, handler.autoCompress);
  }

  /**
   * Sends a RESPONSE packet (§11.2). Single-packet form only for now, since oversized
   * responses require the §10 Resource path (advertisement flag `p`,
   * `is_response = True`).
   * @param {any} response
   * @param {Uint8Array} requestId
   * @param {boolean} autoCompress
   * @private
   */
  async _sendResponse(response, requestId, autoCompress) {
    const packed = MicroMsgPack.encode([requestId, response]);
    if (packed.length > this.mdu) {
      // §11.2: oversized RESPONSE via the §10 Resource pipeline (adv flag `p`,
      // `q=requestId`). The assembled bytes are the same `[request_id, response]`
      // msgpack envelope as the single-packet form.
      const resource = new Resource({
        data: packed,
        link: this,
        isResponse: true,
        requestId,
        bz2: this.bz2,
        autoCompress,
      });
      await resource.advertise();
      return;
    }
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.linkId,
      contextByte: ContextType.RESPONSE,
      payload: packed,
    });
    await this.send(packet);
  }

  /**
   * Initiator: correlate an inbound RESPONSE with a pending REQUEST (§11.2).
   *
   * Decodes the msgpack `[request_id, response]` envelope, verifies element [0]
   * matches a tracked outbound REQUEST, and resolves that request's Promise.
   * Mismatched and spurious responses are dropped. The security note in §11.2
   * makes the id check mandatory.
   * @param {Packet} decrypted
   * @private
   */
  async _handleResponse(decrypted) {
    let decoded;
    try {
      decoded = MicroMsgPack.decode(
        /** @type {Uint8Array} */ (decrypted.payload),
      );
    } catch (err) {
      log("Link", `Dropping malformed RESPONSE: ${err}`, LogLevel.WARNING);
      return;
    }
    if (!Array.isArray(decoded) || decoded.length < 2) {
      log(
        "Link",
        `Dropping RESPONSE with bad envelope shape`,
        LogLevel.WARNING,
      );
      return;
    }
    const [requestId, response] = decoded;
    if (!(requestId instanceof Uint8Array) || requestId.length !== 16) {
      log("Link", `Dropping RESPONSE with bad request_id`, LogLevel.WARNING);
      return;
    }
    await this._resolveResponse(requestId, response);
  }

  /**
   * Initiator: a §11.2 RESPONSE whose body arrived via a §10 Resource
   * transfer.
   *
   * Two response shapes exist on the wire:
   *
   * 1. Envelope form: the assembled `resource.data` is the msgpack envelope
   *    `[request_id, response]`. Used by oversized non-file responses on
   *    both sides.
   * 2. File-with-metadata form (§10.4 `x` flag): the raw payload bytes ride
   *    `resource.data` with no envelope, the request id travels in the
   *    advertisement `q` field, and the decoded metadata is attached to the
   *    Resource. rngit's `/git/fetch` bundle responses use this shape.
   *
   * @param {import("../core/resource.js").Resource} resource
   * @returns {Promise<void>}
   * @private
   */
  async _handleResourceResponse(resource) {
    if (resource.hasMetadata) {
      const requestId = /** @type {Uint8Array} */ (resource.requestId);
      if (!requestId || requestId.length !== 16) {
        log(
          "Link",
          "Dropping metadata RESPONSE without request_id",
          LogLevel.WARNING,
        );
        return;
      }
      const entry = this.pendingRequests.get(toHex(requestId));
      if (!entry) {
        log(
          "Link",
          `RESPONSE for unknown REQUEST ${toHex(requestId)}; dropping`,
          LogLevel.DEBUG,
        );
        return;
      }
      clearTimeout(entry.timer);
      this.pendingRequests.delete(toHex(requestId));
      // Deliver metadata before resolving so callers relying on the
      // `onMetadata` hook observe it as soon as `await request()` returns.
      if (entry.onMetadata) entry.onMetadata(resource.metadata);
      entry.signalSettled?.(undefined);
      entry.resolve(resource.data);
      return;
    }

    let decoded;
    try {
      decoded = MicroMsgPack.decode(/** @type {Uint8Array} */ (resource.data));
    } catch (err) {
      log(
        "Link",
        `Dropping malformed Resource RESPONSE: ${err}`,
        LogLevel.WARNING,
      );
      return;
    }
    if (!Array.isArray(decoded) || decoded.length < 2) {
      log(
        "Link",
        `Dropping Resource RESPONSE with bad envelope shape`,
        LogLevel.WARNING,
      );
      return;
    }
    const [requestId, response] = decoded;
    if (!(requestId instanceof Uint8Array) || requestId.length !== 16) {
      log(
        "Link",
        `Dropping Resource RESPONSE with bad request_id`,
        LogLevel.WARNING,
      );
      return;
    }
    await this._resolveResponse(requestId, response);
  }

  /**
   * Resolves a pending REQUEST with a decoded RESPONSE value, enforcing the
   * §11.2 request_id match. Unknown / spurious responses are dropped.
   * @param {Uint8Array} requestId
   * @param {any} response
   * @returns {Promise<void>}
   * @private
   */
  async _resolveResponse(requestId, response) {
    const entry = this.pendingRequests.get(toHex(requestId));
    if (!entry) {
      log(
        "Link",
        `RESPONSE for unknown REQUEST ${toHex(requestId)}; dropping`,
        LogLevel.DEBUG,
      );
      return;
    }
    clearTimeout(entry.timer);
    this.pendingRequests.delete(toHex(requestId));
    entry.signalSettled?.(undefined);
    entry.resolve(response);
  }

  /**
   * Enforces a handler's `allow` mode against the link's remote identity (§11.4).
   *
   * Uses the raw `Allow` enum values from `Destination` (0x00/0x01/0x02) rather
   * than importing the enum, to avoid a link.js ↔ destination.js import cycle.
   *
   * @param {{allow: number, allowedList: Uint8Array[]}} handler
   * @returns {boolean}
   * @private
   */
  _authorizeRequest(handler) {
    const ALLOW_ALL = 0x01; // Destination.Allow.ALL
    const ALLOW_LIST = 0x02; // Destination.Allow.LIST
    if (handler.allow === ALLOW_ALL) return true;
    if (handler.allow === ALLOW_LIST) {
      const remoteHash = this.remoteIdentity?.identityHash;
      if (!remoteHash) return false;
      return handler.allowedList.some(
        (h) => h.length === remoteHash.length && bytesEqual(h, remoteHash),
      );
    }
    return false; // ALLOW_NONE (0x00) and any unknown mode.
  }

  /**
   * Rejects every pending REQUEST with `reason`. Called from the CLOSED status
   * transition so callers awaiting `link.request()` do not hang.
   * @param {string} reason
   * @private
   */
  _rejectPendingRequests(reason) {
    for (const [id] of this.pendingRequests) {
      this._failPendingRequest(id, new Error(reason));
    }
  }

  // -----------------------------------------------------------------------
  // Resources ( PROTOCOL-SPEC.md §10 )
  // -----------------------------------------------------------------------

  /**
   * Registers an outgoing Resource (sender side) keyed by hex(resource.hash).
   * @param {import("../core/resource.js").Resource} resource
   * @internal
   */
  _registerOutgoingResource(resource) {
    if (resource.hash) {
      this.outgoingResources.set(toHex(resource.hash), resource);
    }
  }

  /**
   * Removes an outgoing Resource registration (for example a split resource
   * advancing to its next segment, keyed by the previous segment's hash).
   * @param {Uint8Array} hash
   * @internal
   */
  _unregisterOutgoingResource(hash) {
    this.outgoingResources.delete(toHex(hash));
  }

  /**
   * Removes an incoming Resource registration.
   * @param {Uint8Array} hash
   * @internal
   */
  _unregisterIncomingResource(hash) {
    this.incomingResources.delete(toHex(hash));
  }

  /**
   * Registers an incoming Resource (receiver side) keyed by hex(resource.hash).
   * @param {import("../core/resource.js").Resource} resource
   * @internal
   */
  _registerIncomingResource(resource) {
    if (resource.hash) {
      this.incomingResources.set(toHex(resource.hash), resource);
    }
  }

  /**
   * Routes a completed (or split-assembled) Resource to the §11 machinery or
   * the generic `resource` event, depending on its flags.
   *
   * @param {import("../core/resource.js").Resource} resource
   * @param {import("../core/packet.js").Packet} packet - The advertisement
   *   packet (or final-segment advertisement) that initiated the transfer.
   * @private
   */
  _routeAssembledResource(resource, packet) {
    // §11.1/§11.2: a Resource carrying a REQUEST/RESPONSE body is routed
    // to the §11 machinery on completion instead of the generic event.
    if (resource.isRequest) {
      resource
        .whenComplete()
        .then(() => this._handleResourceRequest(resource))
        .catch((/** @type {Error} */ err) =>
          log(
            "Link",
            `Incoming REQUEST resource failed: ${err}`,
            LogLevel.ERROR,
          ),
        );
    } else if (resource.isResponse) {
      resource
        .whenComplete()
        .then(() => this._handleResourceResponse(resource))
        .catch((/** @type {Error} */ err) =>
          log(
            "Link",
            `Incoming RESPONSE resource failed: ${err}`,
            LogLevel.ERROR,
          ),
        );
    } else {
      this.dispatchEvent(
        new CustomEvent("resource", {
          detail: { packet, resource },
        }),
      );
    }
  }

  /**
   * Feeds a completed segment of a split Resource into its assembler. When
   * the final segment completes, the reassembled synthetic Resource is
   * routed like a single-segment one, and a failed segment fails the whole
   * transfer and rejects any pending REQUEST awaiting it.
   *
   * @param {import("../core/resource.js").Resource} segment
   * @param {import("../core/packet.js").Packet} packet
   * @returns {Promise<void>}
   * @private
   */
  async _trackSplitSegment(segment, packet) {
    const key = toHex(/** @type {Uint8Array} */ (segment.originalHash));
    if (this.failedSplitResources.has(key)) {
      // The transfer already failed — reject late segments outright.
      await Resource._sendReject(
        this,
        /** @type {Uint8Array} */ (segment.hash),
      );
      return;
    }
    let assembler = this.splitResources.get(key);
    if (!assembler) {
      assembler = new SplitResourceAssembler(segment);
      this.splitResources.set(key, assembler);
    }
    segment
      .whenComplete()
      .then((seg) => {
        const assembled = assembler.add(seg);
        if (!assembled) return;
        this.splitResources.delete(key);
        this._routeAssembledResource(assembled, packet);
      })
      .catch((/** @type {Error} */ err) => {
        this.splitResources.delete(key);
        this.failedSplitResources.add(key);
        // Bound the failure-memory (see MAX_FAILED_SPLIT_RESOURCES).
        while (
          this.failedSplitResources.size > Link.MAX_FAILED_SPLIT_RESOURCES
        ) {
          const oldest = this.failedSplitResources.values().next().value;
          if (oldest === undefined) break;
          this.failedSplitResources.delete(oldest);
        }
        log("Link", `Split resource ${key} failed: ${err}`, LogLevel.ERROR);
        // Propagate the failure to a pending REQUEST awaiting this transfer
        // instead of letting it run into the response timeout.
        if (segment.requestId) {
          this._failPendingRequest(toHex(segment.requestId), err);
        }
      });
  }

  /**
   * Routes an inbound RESOURCE part to the incoming resource whose hashmap
   * claims it (§10.6). Parts carry no resource id, so matching is by map_hash.
   * @param {Uint8Array} chunk
   * @returns {Promise<void>}
   * @private
   */
  async _routeResourcePart(chunk) {
    for (const resource of this.incomingResources.values()) {
      const placed = await resource.receivePart(chunk);
      if (placed) return;
    }
    log(
      "Link",
      "RESOURCE part matched no incoming resource; dropping",
      LogLevel.DEBUG,
    );
  }

  /**
   * Extracts the 32-byte resource_hash from a RESOURCE_REQ body for routing.
   * Body shape (§10.5): `exhausted(1) ‖ [last_map_hash(4) if exhausted] ‖ resource_hash(32) ‖ …`.
   * @param {Uint8Array} body
   * @returns {Uint8Array}
   * @private
   */
  static _resourceHashFromRequest(body) {
    const offset = body[0] === 0xff ? 5 : 1;
    return body.subarray(offset, offset + 32);
  }

  // -----------------------------------------------------------------------
  // Inbound dispatch
  // -----------------------------------------------------------------------

  /**
   * Queues and processes an inbound packet addressed to this link.
   * @param {Packet} packet
   * @param {import("../interfaces/base.js").Interface | null} [receivingInterface] -
   *   Interface the packet arrived on. On the initiator side the LRPROOF's
   *   arrival interface becomes {@link Link.attachedInterface} (the reference
   *   sets `attached_interface` at proof validation), pinning the return
   *   path for the rest of the link's lifetime.
   */
  async receive(packet, receivingInterface = null) {
    this._rxQueue = this._rxQueue
      .then(() => this._processPacket(packet, receivingInterface))
      .catch((err) => {
        log("Link", `Error processing packet: ${err}`, LogLevel.ERROR);
      });
    await this._rxQueue;
  }

  /**
   * Handles a single inbound packet after handshake completion: verifies
   * proofs, decrypts Token-encrypted packets, and dispatches by context.
   * @param {Packet} packet
   * @param {import("../interfaces/base.js").Interface | null} [receivingInterface]
   * @private
   */
  async _processPacket(packet, receivingInterface = null) {
    log(
      "Link",
      `Processing ${getEnumName(PacketType, packet.packetType)} packet (ctx ${getEnumName(ContextType, packet.contextByte)}) for link ${toHex(this.linkId)}`,
      LogLevel.DEBUG,
    );
    this.lastInboundTime = Date.now();

    // LRPROOF is processed before keys exist (it's the handshake step that
    // triggers key derivation on the initiator side).
    if (
      packet.packetType === PacketType.PROOF &&
      packet.contextByte === ContextType.LRPROOF
    ) {
      if (this.initiator) await this._handleLRPROOF(packet, receivingInterface);
      return;
    }

    const unencrypted = isLinkPacketUnencrypted(
      packet.packetType,
      packet.contextByte,
    );
    let payload = packet.payload;
    if (!unencrypted) {
      if (!this.token) {
        throw new Error("Encrypted link packet received before handshake.");
      }
      payload = await this.token.decrypt(
        /** @type {Uint8Array} */ (packet.payload),
      );
    }

    const decrypted = new Packet({
      headerType: packet.headerType,
      hops: packet.hops,
      transportType: packet.transportType,
      destinationType: packet.destinationType,
      packetType: packet.packetType,
      contextFlag: packet.contextFlag,
      destinationHash: packet.destinationHash,
      contextByte: packet.contextByte,
      payload,
      transportId: packet.transportId,
      raw: packet.raw,
    });

    switch (decrypted.contextByte) {
      case ContextType.NONE:
        if (decrypted.packetType === PacketType.DATA) {
          // Emit the explicit-form PROOF receipt for this DATA packet.
          if (this.transport) await this._provePacket(packet);
          this.dispatchEvent(
            new CustomEvent("data", {
              detail: { packet: decrypted, link: this.linkId },
            }),
          );
        } else if (decrypted.packetType === PacketType.PROOF) {
          await this._handleLinkProof(decrypted);
        }
        break;

      case ContextType.RESOURCE_REQ: {
        // §10.5: receiver → sender. Route to the outgoing resource by hash.
        const reqHash = Link._resourceHashFromRequest(decrypted.payload);
        const outgoing = this.outgoingResources.get(toHex(reqHash));
        if (outgoing) {
          await outgoing.handleRequest(decrypted.payload);
        } else {
          log(
            "Link",
            "RESOURCE_REQ for unknown resource; dropping",
            LogLevel.DEBUG,
          );
        }
        break;
      }

      case ContextType.RESOURCE:
        // §10.6: a raw encrypted slice — route by map_hash matching.
        await this._routeResourcePart(decrypted.payload);
        break;

      case ContextType.RESOURCE_ADV: {
        // §10.4: receiver accepts an incoming transfer and starts requesting.
        const incoming = await Resource.accept(this, decrypted, {
          bz2: this.bz2,
          maxSize: this.maxResourceSize,
        });
        if (!incoming) break;
        // Download progress: route the segments' part progress to the
        // pending REQUEST awaiting this response, if it asked for it.
        if (incoming.isResponse && incoming.requestId) {
          const entry = this.pendingRequests.get(toHex(incoming.requestId));
          if (entry?.onProgress) {
            incoming.addEventListener("progress", (/** @type {any} */ e) => {
              const { received, total } = e.detail;
              const size = incoming.uncompressedSize;
              entry.onProgress?.({
                direction: "response",
                loaded: total ? Math.round((received / total) * size) : 0,
                total: size,
                segmentIndex: incoming.segmentIndex,
                segmentTotal: incoming.totalSegments,
              });
            });
          }
        }
        if (incoming.totalSegments > 1) {
          // §10.3: split resource — route only the reassembled whole.
          await this._trackSplitSegment(incoming, decrypted);
        } else {
          this._routeAssembledResource(incoming, decrypted);
        }
        await incoming.requestNext();
        break;
      }

      case ContextType.RESOURCE_HMU: {
        // §10.7: hashmap continuation for the receiver.
        const hmuHash = decrypted.payload.subarray(0, 32);
        const incomingHmu = this.incomingResources.get(toHex(hmuHash));
        if (incomingHmu) await incomingHmu.hashmapUpdate(decrypted.payload);
        break;
      }

      case ContextType.RESOURCE_PRF: {
        // §10.8: receiver → sender proof. Route by resource_hash = body[0:32].
        const prfHash = decrypted.payload.subarray(0, 32);
        const outgoingPrf = this.outgoingResources.get(toHex(prfHash));
        if (outgoingPrf) {
          await outgoingPrf.validateProof(decrypted.payload);
        }
        break;
      }

      case ContextType.RESOURCE_ICL: {
        // §10.9: initiator cancel → cancel the matching incoming resource.
        const iclHash = decrypted.payload.subarray(0, 32);
        const incomingIcl = this.incomingResources.get(toHex(iclHash));
        if (incomingIcl) await incomingIcl.handleIncomingCancel();
        break;
      }

      case ContextType.RESOURCE_RCL: {
        // §10.9: receiver reject → mark the matching outgoing resource rejected.
        const rclHash = decrypted.payload.subarray(0, 32);
        const outgoingRcl = this.outgoingResources.get(toHex(rclHash));
        if (outgoingRcl) await outgoingRcl.handleRejection();
        break;
      }

      case ContextType.KEEPALIVE:
        // Responder answers a 0xFF ping with a 0xFE pong.
        if (
          !this.initiator &&
          decrypted.payload.length === 1 &&
          decrypted.payload[0] === 0xff
        ) {
          await this._sendKeepalive(false);
        }
        this.dispatchEvent(
          new CustomEvent("keepalive", { detail: { packet: decrypted } }),
        );
        break;

      case ContextType.LRRTT:
        if (!this.initiator) await this._handleLRRTT(decrypted);
        break;

      case ContextType.REQUEST:
        // Server side: dispatch to the responder destination's handlers.
        // request_id is derived from the ORIGINAL (encrypted-raw) packet.
        await this._handleRequest(packet, decrypted);
        break;

      case ContextType.RESPONSE:
        // Initiator side: correlate with a pending REQUEST.
        await this._handleResponse(decrypted);
        break;

      case ContextType.LINKCLOSE:
        await this._handleLinkClose(decrypted);
        break;

      case ContextType.LINKIDENTIFY:
        await this._handleIdentify(decrypted);
        break;

      case ContextType.CHANNEL: {
        // Reliable typed-message layer. Prove before delivery, then hand the
        // plaintext envelope to the channel for ordering/dispatch.
        if (this.transport) await this._provePacket(packet);
        this.getChannel()._receive(decrypted.payload);
        break;
      }

      default:
        log(
          "Link",
          `Ignored packet with unknown context: 0x${decrypted.contextByte.toString(16)}`,
          LogLevel.WARNING,
        );
    }
  }

  // -----------------------------------------------------------------------
  // Watchdog (LINKS.md §6.7)
  // -----------------------------------------------------------------------

  /**
   * Starts the 1-second watchdog timer that monitors link liveness.
   * @private
   */
  _startWatchdog() {
    if (this._watchdogTimer) return;
    this._watchdogTimer = setInterval(() => this._watchdogJob(), 1000);
  }

  /**
   * Stops the watchdog timer.
   * @private
   */
  _stopWatchdog() {
    if (this._watchdogTimer) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = null;
    }
  }

  /**
   * Periodic watchdog tick: tears down stale links and sends initiator keepalives.
   * @private
   */
  _watchdogJob() {
    log("Link", `Watchdog tick for ${toHex(this.linkId)}`, LogLevel.EXTREME);
    const now = Date.now();
    // Resource watchdog (Python Resource.__watchdog_job parity): drive every
    // registered transfer's stall detection while the link is alive. This is
    // the only thing that bounds a stalled transfer on a link whose peer
    // keeps answering keepalives — such links never go stale.
    for (const resource of this.outgoingResources.values()) {
      try {
        resource._watchdogTick?.(now);
      } catch (/** @type {any} */ e) {
        log("Link", `Resource watchdog tick failed: ${e}`, LogLevel.ERROR);
      }
    }
    for (const resource of this.incomingResources.values()) {
      try {
        resource._watchdogTick?.(now);
      } catch (/** @type {any} */ e) {
        log("Link", `Resource watchdog tick failed: ${e}`, LogLevel.ERROR);
      }
    }
    if (now >= this.lastInboundTime + this.staleTime * 1000) {
      // Send the LINKCLOSE like the reference implementations do when a link
      // goes stale (status STALE → teardown packet → CLOSED with TIMEOUT).
      // The peer may well still be reachable — asymmetric path
      // loss (our keepalive pings dropped, its traffic would get through),
      // a route that recovered between the last failed ping and now — and
      // a LINKCLOSE lets it tear its side down at once instead of waiting
      // out its own staleness window. Best-effort, fire-and-forget: on a
      // fully dead path the packet is dropped silently and the peer learns
      // from its own watchdog, exactly as if we had sent nothing.
      this._sendLinkClose().catch((e) =>
        log("Link", `Stale teardown send failed: ${e}`, LogLevel.ERROR),
      );
      this.teardownReason = LinkTeardownReason.TIMEOUT;
      this.status = LinkStatus.CLOSED;
      this.dispatchEvent(
        new CustomEvent("close", { detail: { link: this.linkId } }),
      );
      return;
    }
    // Send a keepalive ping when there has been no inbound traffic for an
    // interval, rate-limited to one per interval by the last-keepalive-sent
    // timestamp. Sending a keepalive must NOT refresh
    // liveness — only *inbound* traffic (and link proofs) refresh it; a
    // keepalive send touches just the egress-cadence clock. Resetting the
    // stale clock on our own
    // ping made an initiator-side link whose peer had vanished (connection
    // drop without a teardown — interface loss, rnsd restart, peer going out
    // of range) look ACTIVE forever: every watchdog tick sent a ping into the
    // void and reset `lastInboundTime`, so the stale branch never fired, the
    // link was never evicted, and every send over the zombie link silently
    // vanished while callers were told delivery succeeded.
    if (
      this.initiator &&
      now >= this.lastInboundTime + this.keepaliveInterval * 1000 &&
      now >= this.lastKeepaliveTime + this.keepaliveInterval * 1000
    ) {
      this.lastKeepaliveTime = now;
      this._sendKeepalive(true).catch((e) =>
        log("Link", `Keepalive failed: ${e}`, LogLevel.ERROR),
      );
    }
  }

  /**
   * Recomputes the keepalive and stale intervals from the measured RTT.
   * @private
   */
  _updateKeepalive() {
    const interval =
      this.rtt * (Link.KEEPALIVE_MAX_SECS / Link.KEEPALIVE_MAX_RTT_SECS);
    this.keepaliveInterval = Math.max(
      Math.min(interval, Link.KEEPALIVE_MAX_SECS),
      Link.KEEPALIVE_MIN_SECS,
    );
    this.staleTime = this.keepaliveInterval * Link.STALE_FACTOR;
  }
}
