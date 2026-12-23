/**
 * @module @reticulum/core/src/transport/transport.js
 * @description Central packet router for a Reticulum node.
 *
 * Routes packets emitted by Interfaces, maintains path and announce tables,
 * and drives Link/Channel establishment. microReticulum's `Transport` covers
 * the same responsibilities for embedded targets and is a useful behavioral
 * cross-reference.
 */

/* @ts-self-types="../../types/src/transport/transport.d.ts" */

import { Destination, Direction } from "../core/destination.js";
import { Identity } from "../core/identity.js";
import {
  ContextType,
  DestType,
  getEnumName,
  HeaderType,
  PATHFINDER_M,
  Packet,
  PacketType,
  TransportType,
} from "../core/packet.js";
import { PacketReceipt, ReceiptStatus } from "../core/packet_receipt.js";
import { bytesEqual, concatBytes, toHex } from "../utils/encoding.js";
import { LogLevel, log } from "../utils/log.js";
import { generateStamp } from "../utils/stamper.js";
import {
  DEFAULT_DESTINATION_COST,
  DEFAULT_DESTINATION_VALUE,
  DEFAULT_LR_COST,
  DEFAULT_PR_COST,
  DEFAULT_PR_VALUE,
  EXT_PAYLOAD_MARKER,
  PR_EXT_HEADER_LENGTH,
  STAMP_LENGTH,
  stampValid,
  stampValue,
} from "../utils/stamps.js";
import { aspectNameHash } from "./discovery.js";
import { IdentityCache } from "./identity-cache.js";
import { Link } from "./link.js";
import { PathState, RoutingTable } from "./router.js";

/**
 * Network MTU in bytes (protocol-fixed). Kept locally to avoid a
 * transport and reticulum import cycle, and the canonical static lives on
 * {@link import("../core/reticulum.js").Reticulum}.
 */
const MTU = 500;
/**
 * Base per-hop timeout in seconds (protocol-fixed). See the {@link MTU} note on
 * why it is mirrored here.
 */
const DEFAULT_PER_HOP_TIMEOUT_SECS = 6;
/**
 * Minimum acceptable interface bitrate in bits/s (protocol-fixed). See the
 * {@link MTU} note on why it is mirrored here.
 */
const MINIMUM_BITRATE = 5;

/**
 * Thrown when an identity cannot be recalled or solicited for a destination hash.
 */
export class UnknownIdentityError extends Error {
  /**
   * @param {Uint8Array} destinationHash
   * @param {string} [message]
   */
  constructor(destinationHash, message) {
    const hex = toHex(destinationHash);
    super(message || `Cannot deliver: identity for ${hex} is unknown`);
    this.name = "UnknownIdentityError";
    /** @type {Uint8Array} */
    this.destinationHash = destinationHash;
  }
}

/**
 * The central network router for the Reticulum node.
 * Routes packets emitted by Interfaces.
 */
export class TransportCore extends EventTarget {
  /**
   * The well-known `path?` request destination app name (§7.1). Every node
   * resolves its dest_hash identically: `6b9f66014d9853faab220fba47d02761`.
   */
  static PATH_REQUEST_APP_NAME = "rnstransport.path.request";

  /**
   * Creates an empty transport core with no interfaces, links or routes.
   * @param {Object} [options]
   * @param {import("./identity-cache.js").IdentityCache} [options.caches] -
   *   Instance-scoped identity/ratchet/receipt caches (work doc #37). Defaults
   *   to a cache aliasing the deprecated class-level static maps, so behavior
   *   is unchanged for existing callers and the static APIs keep observing
   *   the same state during migration. Pass a fresh `IdentityCache` for hard
   *   isolation between `Reticulum` instances in one process.
   */
  constructor({ caches } = {}) {
    super();
    /**
     * Instance-scoped caches (work doc #37): learned peer identities,
     * announced ratchets and outstanding proof receipts. Dependent packages
     * reach these through the {@link import("../core/reticulum.js").Reticulum}
     * instance they already hold (`rns.transport.recallIdentity(…)`) instead
     * of the deprecated class-level statics.
     * @type {import("./identity-cache.js").IdentityCache}
     */
    this.caches = caches ?? new IdentityCache();
    this.interfaces = new Set();
    this.localDestinations = new Map();
    this.activeLinks = new Map();
    this.routingTable = new RoutingTable();
    // §16: routes hydrated from storage carry `interface: null` (the live
    // object can't be serialised). Resolve the reference by name on first
    // `getRoute` access so egress and bitrate-adaptive timeouts use the correct
    // medium (e.g. TCP vs RNode). Interfaces register after `load()`, so the
    // resolver reads the live `interfaces` set lazily at lookup time.
    this.routingTable.interfaceResolver = (name) => {
      for (const iface of this.interfaces) {
        if (iface.name === name) return iface;
      }
      return null;
    };
    this.defaultInterface = null;

    /**
     * Selective persistence coordinator (#16). Set by `Reticulum` after it
     * constructs the adapter-backed Persistor, and it stays null when persistence is
     * disabled. `sendPacket` notifies it whenever we transmit to a real
     * (non-link) destination so the peer is remembered across restarts.
     * @type {import("../storage/persistor.js").Persistor|null}
     */
    this.persistor = null;

    // §7.2.2: path-request dedup tags (unique_tag = dest_hash || tag). An
    // insertion-ordered Set gives O(1) has/add plus FIFO eviction of the
    // oldest entry — the bounded tag-memory semantics of the reference
    // implementations (32,000 entries) without their O(n) list scans.
    /** @type {Set<string>} */
    this.discoveryPrTags = new Set();
    /** @type {number} */
    this.maxPrTags = 32000;

    // §Transport.packet_hashlist: inbound packet-hash dedup ring (two-set
    // double-buffered, culled at hashlistMaxsize/2). A leaf
    // keeps a small ring; announces are exempt (their random_blob replay
    // protection lives in the RoutingTable). In-memory only for now (#16
    // stretch — persisting it has marginal value across a restart). Entries
    // are full packet-hash hex strings; at the reference-scale max of one
    // million that is a real (but bounded) memory footprint — both reference
    // implementations accept the same trade.
    /** @type {Set<string>} */
    this.packetHashlist = new Set();
    /** @type {Set<string>} */
    this.packetHashlistPrev = new Set();
    this.hashlistMaxsize = 1_000_000;

    // §Path requests: timestamp (seconds) of the last `path?` request this
    // node sent per destination. Feeds the
    // PATH_REQUEST_MIN_INTERVAL_SECS minimum-interval gate for automated re-requests in
    // {@link requestPathAuto}. Entries older than PATH_REQUEST_GATE_TIMEOUT_SECS
    // are culled by the sweep.
    /** @type {Map<string, number>} */
    this.pathRequests = new Map();

    // §In-flight path requests (RNS 1.5.0): destinations with a `path?`
    // request *outstanding and unanswered*. Set by {@link requestPath},
    // cleared on a matching announce or when we answer a PR ourselves for a
    // local dest, culled at PATH_REQUEST_GATE_TIMEOUT_SECS. This is the
    // held-announce waiting-request exemption (an announce for a dest we
    // asked about must never be delayed past its freshness window) — kept
    // *separate* from {@link pathRequests} so the egress MI gate (which only
    // cares when we last asked) is unaffected by announce receipts clearing
    // the in-flight table.
    /** @type {Map<string, number>} */
    this.inflightPathRequests = new Map();

    /** @type {Map<string, Promise<import("../core/identity.js").Identity>>} */
    this._inflightIdentitySolicitations = new Map();

    // Lazily-started sweep (the counterpart of the reference implementations'
    // interface jobs / table culling): drains held announces one per interval
    // and culls stale path-request entries. Only runs while there is
    // something to do.
    /** @type {ReturnType<typeof setInterval>|null} */
    this._sweepTimer = null;
  }

  /**
   * Attaches an interface that emits "packet" events.
   * @param {import("../interfaces/base.js").Interface} iface
   * @param {boolean} isDefault
   */
  addInterface(iface, isDefault = false) {
    this.interfaces.add(iface);
    if (isDefault) this.defaultInterface = iface;

    // 1. Hook into the Interface's existing outbound Framer
    // Since iface.writable is the input to the interface framer stream
    // (HDLC or KISS), we just get a writer for it. Reconnecting interfaces
    // (TCP / local / WebSocket clients, WebRTC) replace their streams on
    // every re-establishment and drop the stale writer, so re-acquire on
    // each `connected` event — without this the interface could never
    // transmit again after a connectivity drop and recovery (broadcast()
    // silently skips writer-less interfaces, _transmit() throws).
    // Interfaces without a byte stream of their own (listening servers, the
    // AutoInterface parent) expose no usable writable and are skipped.
    const refreshPacketWriter = () => {
      let writable = null;
      try {
        writable = iface.writable;
      } catch (_e) {
        // A throwing getter marks a stream-less interface type.
      }
      if (writable && !iface._packetWriter) {
        iface._packetWriter = writable.getWriter();
      }
    };
    refreshPacketWriter();
    iface.addEventListener("connected", refreshPacketWriter);

    // 2. Listen to the Interface's inbound Packet loop
    iface.addEventListener("packet", (/** @type {any} */ event) => {
      // dispatchEvent discards listener promises: without this guard any
      // rejection anywhere in the ingress pipeline (announce ingest, dedup,
      // proofs, path requests, destination/link receive — including app
      // handlers reached through them) would surface as an unhandled
      // rejection and crash the process.
      this._routeIncomingPacket(event.detail.packet, iface).catch(
        (/** @type {any} */ err) =>
          log("Transport", `Ingress processing failed: ${err}`, LogLevel.ERROR),
      );
    });

    // 3. Handle graceful teardown
    iface.addEventListener("closed", () => this.removeInterface(iface));
    iface.addEventListener("error", (/** @type {any} */ e) =>
      log(
        "Transport",
        `[!] Interface ${iface.name} error: ${e.detail.message}`,
        LogLevel.ERROR,
      ),
    );

    // 4. Offer the transport to interfaces that spawn sub-interfaces (e.g.
    // AutoInterface) so they can auto-register them. No-op for interfaces that
    // don't override attachTransport.
    if (typeof iface.attachTransport === "function") {
      iface.attachTransport(this);
    }

    // Keep interfaces ordered by bitrate (see {@link prioritizeInterfaces};
    // the reference implementations re-sort on transport start and from their
    // jobs loops). JS has no jobs loop, so we re-sort eagerly on every
    // add/remove — same steady state.
    this.prioritizeInterfaces();

    log("Transport", `[+] Transport bound to interface: ${iface.name}`);
  }

  /**
   * Detaches an interface, releases its writer and purges its routes.
   * @param {import("../interfaces/base.js").Interface} iface
   */
  removeInterface(iface) {
    if (iface._packetWriter) {
      iface._packetWriter.releaseLock();
    }
    this.interfaces.delete(iface);
    this.routingTable.dropInterface(iface);
    if (this.defaultInterface === iface) this.defaultInterface = null;
    // Re-sort after removal so iteration order stays bitrate-prioritized.
    this.prioritizeInterfaces();
    log("Transport", `[-] Interface removed: ${iface.name}`, LogLevel.WARNING);
  }

  /**
   * Re-sorts the interface set by nominal bitrate, highest first (matching
   * `Transport::prioritize_interfaces` in microReticulum).
   *
   * Because outbound routing is path-table driven (a packet goes out the
   * interface its path was learned through), this sort does **not** change
   * *which* interface carries a given routed packet. It governs **iteration
   * order**: PLAIN/GROUP broadcasts and any "first available" walk now visit
   * higher-bitrate interfaces first. The genuine per-bitrate behaviors
   * (link timeouts, announce rate limiting) build on this and are tracked as
   * Phase 2 of work doc #20.
   *
   * Interfaces with a missing/non-numeric/zero bitrate sort last instead of
   * aborting the sort, so a single misbehaving interface cannot leave the
   * whole set unsorted.
   */
  prioritizeInterfaces() {
    try {
      const ranked = [...this.interfaces].sort((a, b) => {
        const ba =
          typeof a?.bitrate === "number" && a.bitrate > 0
            ? a.bitrate
            : -Infinity;
        const bb =
          typeof b?.bitrate === "number" && b.bitrate > 0
            ? b.bitrate
            : -Infinity;
        return bb - ba; // descending, highest bitrate first
      });
      this.interfaces = new Set(ranked);
    } catch (/** @type {any} */ e) {
      log(
        "Transport",
        `Could not prioritize interfaces according to bitrate. The contained exception was: ${e}`,
        LogLevel.ERROR,
      );
    }
  }

  /**
   * Registers an active link keyed by its destination hash.
   * @param {Uint8Array} destinationHash
   * @param {import("./link.js").Link} link
   */
  addLink(destinationHash, link) {
    const hex = toHex(destinationHash);
    log("Transport", `Registering link ${hex}`);
    this.activeLinks.set(hex, link);
  }

  /**
   * Removes a previously registered link.
   * @param {Uint8Array} destinationHash
   */
  removeLink(destinationHash) {
    const hex = toHex(destinationHash);
    this.activeLinks.delete(hex);
    log("Transport", `[-] Link closed for ${hex}`);
  }

  /**
   * Binds a local destination so inbound packets for it are delivered locally.
   * @param {import("../core/destination.js").Destination} destination
   */
  bindLocalDestination(destination) {
    const hash = destination.destinationHash;
    if (!hash) return;
    const destHex = toHex(hash);
    log("ROUTER", `Binding local destination: ${destHex}`);
    this.localDestinations.set(destHex, destination);
  }

  /**
   * Removes a previously bound local destination.
   * @param {import("../core/destination.js").Destination} destination
   */
  unbindLocalDestination(destination) {
    const hash = destination.destinationHash;
    if (!hash) return;
    const destHex = toHex(hash);
    this.localDestinations.delete(destHex);
    log("Transport", `[-] Unbinding local destination: ${destHex}`);
  }

  // ---------------------------------------------------------------------
  // Instance-scoped caches (work doc #37)
  // ---------------------------------------------------------------------

  /**
   * Caches or refreshes a learned peer identity (the former
   * `Destination.remember`, now instance-scoped). Dependent packages must call this through the
   * `Reticulum` instance (`rns.transport.rememberIdentity(…)`) instead of the
   * deprecated static so a fragmented install (two physical core copies)
   * still shares one state.
   * @param {Uint8Array} packetHash
   * @param {Uint8Array} destinationHash
   * @param {Uint8Array} publicKey
   * @param {Uint8Array|null} [appData]
   * @param {Uint8Array|null} [stamp] RNS 1.6.0 announce stamp, when valid.
   * @param {number|null} [stampValue] The stamp's fractional value.
   * @param {number|null} [linkCost] The announced link request stamp cost.
   * @returns {Promise<void>}
   */
  async rememberIdentity(
    packetHash,
    destinationHash,
    publicKey,
    appData,
    stamp = null,
    stampValue = null,
    linkCost = null,
  ) {
    await Destination.rememberInto(
      this.caches.knownDestinations,
      packetHash,
      destinationHash,
      publicKey,
      appData,
      stamp,
      stampValue,
      linkCost,
    );
  }

  /**
   * Recalls a learned identity by destination or identity hash
   * (the former `Destination.recall`, now instance-scoped).
   * @param {Uint8Array} targetHash
   * @param {boolean} [fromIdentityHash] Match on identity hash instead of
   *   destination hash.
   * @returns {Promise<import("../core/identity.js").Identity|null>}
   */
  async recallIdentity(targetHash, fromIdentityHash = false) {
    if (this.persistor?.loadPromise && !this.persistor.loaded) {
      await this.persistor.loadPromise;
    }
    return Destination.recallFrom(
      this.caches.knownDestinations,
      targetHash,
      fromIdentityHash,
    );
  }

  /**
   * Recalls a learned identity by destination hash. If the identity is not yet
   * known, it sends a path request and awaits the destination's announce event
   * up to timeoutMs before attempting to recall again.
   *
   * @param {Uint8Array} destinationHash
   * @param {number} [timeoutMs=30000]
   * @returns {Promise<import("../core/identity.js").Identity>}
   * @throws {UnknownIdentityError} when the identity is not known and cannot be solicited within timeout.
   */
  async recallOrSolicitIdentity(destinationHash, timeoutMs = 30_000) {
    if (this.persistor?.loadPromise && !this.persistor.loaded) {
      await this.persistor.loadPromise;
    }
    const identity = await this.recallIdentity(destinationHash);
    if (identity) return identity;

    const destHex = toHex(destinationHash);
    const existing = this._inflightIdentitySolicitations.get(destHex);
    if (existing) {
      return await existing;
    }

    const solicitationPromise = (async () => {
      let foundIdentity = null;
      let cleanup = () => {};
      /** @type {Promise<import("../core/identity.js").Identity | null>} */
      const announcePromise = new Promise((resolve) => {
        let settled = false;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let timer = null;
        cleanup = () => {
          if (timer) clearTimeout(timer);
          this.removeEventListener("announce", onAnnounce);
        };
        /** @param {any} ev */
        const onAnnounce = (ev) => {
          const dh = ev?.detail?.destinationHash;
          if (dh && bytesEqual(dh, destinationHash)) {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(ev.detail.identity ?? null);
          }
        };
        this.addEventListener("announce", onAnnounce);
        if (timeoutMs > 0) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve(null);
          }, timeoutMs);
        }
      });

      try {
        await this.requestPath(destinationHash);
      } catch {
        // Best effort: a late announce may still resolve
      }

      foundIdentity = await announcePromise;
      if (!foundIdentity) {
        foundIdentity = await this.recallIdentity(destinationHash);
      }
      if (!foundIdentity) {
        throw new UnknownIdentityError(destinationHash);
      }
      return foundIdentity;
    })();

    this._inflightIdentitySolicitations.set(destHex, solicitationPromise);
    try {
      return await solicitationPromise;
    } finally {
      this._inflightIdentitySolicitations.delete(destHex);
    }
  }

  /**
   * Caches an announced ratchet public key for a destination
   * (the former `Destination.rememberRatchet`, now instance-scoped).
   * @param {Uint8Array} destinationHash
   * @param {Uint8Array} ratchet
   * @returns {void}
   */
  rememberRatchet(destinationHash, ratchet) {
    Destination.rememberRatchetInto(
      this.caches.knownRatchets,
      destinationHash,
      ratchet,
    );
  }

  /**
   * Recalls the newest non-expired ratchet public key for a destination
   * (the former `Destination.recallRatchet`, now instance-scoped), or
   * `null`.
   * @param {Uint8Array} destinationHash
   * @returns {Uint8Array|null}
   */
  recallRatchet(destinationHash) {
    return Destination.recallRatchetFrom(
      this.caches.knownRatchets,
      destinationHash,
    );
  }

  /**
   * Registers an outstanding proof receipt so an inbound PROOF can find it
   * (the former `PacketReceipt.track`, now instance-scoped).
   * @param {import("../core/packet_receipt.js").PacketReceipt} receipt
   * @returns {void}
   */
  trackReceipt(receipt) {
    receipt.owner = this;
    this.caches.receipts.set(toHex(receipt.truncatedHash), receipt);
  }

  /**
   * Looks up an outstanding receipt by the 16-byte `dest_hash` of an inbound
   * PROOF (the former `PacketReceipt.find`, now instance-scoped).
   * @param {Uint8Array} proofDestHash
   * @returns {import("../core/packet_receipt.js").PacketReceipt|null}
   */
  findReceipt(proofDestHash) {
    return this.caches.receipts.get(toHex(proofDestHash)) ?? null;
  }

  /**
   * Dispatches an inbound packet to the matching local destination or link,
   * or drops it if no route exists.
   * @param {import("../core/packet.js").Packet} packet
   * @param {import("../interfaces/base.js").Interface} receivingInterface
   * @private
   */
  async _routeIncomingPacket(packet, receivingInterface) {
    // §2.4: every transit hop — including the hop to us — increments the hop
    // counter. Announces read this as the distance-to-us when populating the
    // path table.
    packet.hops = (packet.hops ?? 0) + 1;

    // 1. Log arrival
    log(
      "ROUTER",
      `Processing packet type ${getEnumName(PacketType, packet.packetType)} (ctx ${getEnumName(ContextType, packet.contextByte)}) for ${toHex(packet.destinationHash)}`,
    );

    // Destination hash hex, reused by several branches below.
    const destHex = toHex(packet.destinationHash);

    // If it's an ANNOUNCE, the router handles it, but don't re-broadcast it!
    if (packet.packetType === PacketType.ANNOUNCE) {
      await this._handleAnnounce(packet, receivingInterface);
      return; // STOP! Do not pass to any other logic.
    }

    // §Transport.packet_filter: drop a non-announce packet whose hash we've
    // already seen (announces are exempt — replay protection is the
    // RoutingTable random_blob check). Bypass contexts that legitimately recur
    // or carry their own sequencing (resource/channel/keepalive flows).
    if (await this._isDuplicate(packet)) {
      log(
        "Transport",
        `Dropped duplicate packet for ${destHex}`,
        LogLevel.DEBUG,
      );
      return receivingInterface?.packetFilterHit?.();
    }

    // §6.5: a regular PROOF (packet_type=PROOF, context=NONE) is addressed to
    // the 16-byte truncation of the proved packet's hash — a synthetic
    // ProofDestination, not a registered local dest. Intercept it here and
    // resolve the matching outbound PacketReceipt. Link proofs (dest = link_id)
    // and LRPROOFs (context=0xFF) are routed by their respective handlers.
    if (
      packet.packetType === PacketType.PROOF &&
      packet.contextByte === ContextType.NONE &&
      !this.activeLinks.has(destHex)
    ) {
      await this._handleProof(packet);
      return;
    }

    // §7.1: a `path?` request is a DATA packet addressed to the well-known
    // `rnstransport.path.request` PLAIN destination. Every node intercepts it
    // (it's not a registered local dest) and answers if it owns the target.
    if (
      packet.packetType === PacketType.DATA &&
      bytesEqual(packet.destinationHash, await this._pathRequestDestHash())
    ) {
      await this._handlePathRequest(packet, receivingInterface);
      return;
    }

    // 2. Check whether the packet is for us: a registered local destination
    // or an active link receives it locally.
    if (this.localDestinations.has(destHex)) {
      log("Transport", `Packet to local destination ${destHex}`);
      const destination = this.localDestinations.get(destHex);
      // Python Transport.inbound (local-destination LINKREQUEST handling):
      // clamp the signalled MTU to what the receiving interface can carry
      // before the destination — and the Link it accepts — adopts it.
      if (packet.packetType === PacketType.LINKREQUEST) {
        Link.clampLrMtu(packet, receivingInterface);
      }
      await destination.receive(packet, receivingInterface);
      return; // STOP! Success.
    }

    // 3. If it's for an active link, route it there. The arrival interface
    // rides along: the reference pins `Link.attached_interface` from the
    // interfaces its handshake packets arrive on, so the link's return path
    // is its arrival interface for the link's lifetime.
    if (this.activeLinks.has(destHex)) {
      log("Transport", `Packet to LINK ${destHex}`);
      const link = this.activeLinks.get(destHex);
      await link.receive(packet, receivingInterface);
      return; // STOP! Success.
    }

    // 4. Not addressed to us and no announce/proof/path-request handler
    // claimed it. This node is a leaf — it has no transport-node forwarding
    // path table for third parties — so the packet is dropped.
    log(
      "ROUTER",
      `Packet for ${destHex} is not for us. Dropping.`,
      LogLevel.DEBUG,
    );
    log(
      "ROUTER",
      `Registered local destinations: ${Array.from(this.localDestinations.keys()).join(", ")}`,
      LogLevel.DEBUG,
    );
  }

  /**
   * Validates and ingests an ANNOUNCE packet (SPEC.md §4.5).
   *
   * Delegates the body parse, Ed25519 signature verification and destination
   * hash recomputation to {@link Identity.validateAnnounce} (steps 1-3), then
   * performs the public-key collision rejection (step 4) and caches the
   * identity / app_data / ratchet (step 6). Forged or malformed announces are
   * dropped silently, and a validated announce is also dispatched as an `announce`
   * event for application-layer handlers (§4.4 name_hash filtering, contact
   * list population, etc.).
   *
   * @param {import("../core/packet.js").Packet} packet
   * @param {import("../interfaces/base.js").Interface|null} receivingInterface
   *   Interface the announce arrived on, recorded as the outbound interface
   *   for the learned path.
   * @private
   */
  async _handleAnnounce(packet, receivingInterface) {
    const destHex = toHex(packet.destinationHash);

    // §RNS 1.5.1 (d80245b6): an announce frame larger than the protocol MTU
    // (500 bytes) is nonsensical — a legitimate announce always fits in one
    // packet — and is counted as a protocol violation on the receiving
    // interface, like the Python reference's inbound traffic-class handler.
    if ((packet.raw?.length ?? 0) > MTU) {
      return receivingInterface?.protocolViolation?.(
        `Excessive announce packet frame size of ${packet.raw?.length} bytes`,
      );
    }

    // Self-announce filter (SPEC.md §9.5 / §4.5 step 8): never ingest our own
    // destinations — otherwise we'd populate our contact list with ourselves.
    if (this.localDestinations.has(destHex)) {
      log(
        "Transport",
        `Ignoring ANNOUNCE for local destination ${destHex}`,
        LogLevel.DEBUG,
      );
      return;
    }

    const result = await Identity.validateAnnounce(
      packet.destinationHash,
      packet.contextFlag,
      packet.payload,
      {
        checkStamps: TransportCore.STAMPS_ENABLED,
        requiredStampValue: /** @type {any} */ (receivingInterface)
          ?.destinationCost,
        enforceStamps:
          TransportCore.STAMPS_ENABLED && TransportCore.STAMPS_ENFORCED,
      },
    );
    if (!result) {
      // An invalid announce signature counts as a protocol violation on the
      // receiving interface (the blackholed case is transport-mode, #23 —
      // not handled here yet). validateAnnounce collapses body-too-short /
      // bad-signature / hash-mismatch into `null`; all three are
      // malformed/spoofed inbound traffic.
      return receivingInterface?.protocolViolation?.(
        `Invalid announce signature for ${destHex}`,
      );
    }

    // §Ingress control: every signature-valid announce counts toward the
    // receiving interface's announce-frequency window, whether or not the
    // path table accepts it. Interfaces not deriving from the base class
    // (ad-hoc test doubles) simply have no ingress control.
    receivingInterface?.receivedAnnounce?.();

    // §Ingress control: while an announce burst is latched, announces for
    // *unknown* destinations are held on the receiving interface for delayed
    // release instead of processed now. Known
    // destinations pass (their re-announce cadence is governed by the
    // random_blob/path-table rules), as do destinations we have an
    // outstanding `path?` request for — the announce we asked to hear about
    // must never be delayed past its freshness window. Keyed off the
    // in-flight PR table (RNS 1.5.0), which is cleared on announce receipt —
    // distinct from the egress MI-gate `pathRequests`.
    if (!this.routingTable.hasRoute(packet.destinationHash)) {
      if (
        !this.inflightPathRequests.has(destHex) &&
        receivingInterface?.shouldIngressLimit?.()
      ) {
        receivingInterface.holdAnnounce(packet);
        this._ensureSweep();
        return; // Re-enters the pipeline when the sweep releases it.
      }
    }

    const {
      identity,
      nameHash,
      randomHash,
      ratchet,
      appData,
      stamp,
      stampValue,
      linkCost,
    } = result;

    // §4.5 step 4 — public-key collision rejection. First-announcer-wins: a
    // different public_key for an already-known destination_hash is treated as
    // a hash-collision / spoofing attempt and rejected even though the
    // signature is otherwise valid. (In practice this requires a 2^128 hash
    // collision, so it should never fire — but the defense is non-optional.)
    const existing = this.caches.knownDestinations.get(destHex);
    if (existing && !bytesEqual(existing.publicKey, identity.publicKey)) {
      log(
        "Transport",
        `CRITICAL: public-key collision for ${destHex} — rejecting announce`,
        LogLevel.ERROR,
      );
      return;
    }

    // §4.5 step 6 — cache the announce contents. The RNS 1.6.0 stamp
    // metadata rides along so link planners can recall the announced
    // link cost and path-request senders can recall stamp values.
    const packetHash = await packet.getHash();
    await this.rememberIdentity(
      packetHash,
      packet.destinationHash,
      identity.publicKey,
      appData,
      stamp,
      stampValue,
      linkCost,
    );
    if (ratchet) {
      this.rememberRatchet(packet.destinationHash, ratchet);
    }

    // §7 path-table population: remember how to reach this destination. The
    // next hop is the transport node that rebroadcast the announce (its id
    // sits in the HEADER_2 transportId slot), or the destination itself when
    // the announce reached us directly (HEADER_1, 1 hop).
    const nextHop = packet.transportId ?? packet.destinationHash;
    const added = this.routingTable.addOrUpdateRoute(packet.destinationHash, {
      nextHop,
      hops: packet.hops,
      viaInterface: receivingInterface,
      randomBlob: randomHash,
    });
    if (added) {
      log(
        "Transport",
        `Path to ${destHex} is now ${packet.hops} hop(s) away via ${toHex(nextHop)}`,
        LogLevel.DEBUG,
      );
    }

    // §In-flight path requests (RNS 1.5.0): a validated announce for this
    // destination resolves any outstanding PR we sent — pop it so a later announce for the same dest is no longer exempt from
    // the held-announce hold (and so the in-flight table doesn't grow
    // unbounded between sweeps).
    this.inflightPathRequests.delete(destHex);

    log(
      "Transport",
      `Validated announce from ${destHex} (name_hash=${toHex(nameHash)}, ratchet=${ratchet ? "yes" : "no"})`,
      LogLevel.DEBUG,
    );
    this.dispatchEvent(
      new CustomEvent("announce", {
        detail: {
          destinationHash: packet.destinationHash,
          identity,
          nameHash,
          randomHash,
          ratchet,
          appData,
          stamp,
          stampValue,
          linkCost,
          packet,
        },
      }),
    );
  }

  /**
   * Resolves an inbound regular PROOF packet (§6.5) against the outstanding
   * {@link PacketReceipt} tracked for the proved outbound DATA packet.
   *
   * The PROOF's `dest_hash` is the 16-byte truncation of the proved packet's
   * hash, and the receipt is looked up by that key, then the proof body is
   * length-dispatched (96 B explicit / 64 B implicit) and the Ed25519
   * signature verified. On success the receipt is marked delivered and its
   * callback fired, and otherwise the proof is dropped silently (no NACK, §6.5.5).
   *
   * @param {import("../core/packet.js").Packet} packet
   * @private
   */
  async _handleProof(packet) {
    const receipt = this.findReceipt(packet.destinationHash);
    if (!receipt || receipt.status !== ReceiptStatus.SENDING) {
      log(
        "Transport",
        `No outstanding receipt for PROOF ${toHex(packet.destinationHash)}`,
        LogLevel.DEBUG,
      );
      return;
    }
    if (await receipt.validateProof(packet.payload)) {
      receipt.setDelivered();
      // §7 path-health: a validated proof confirms the path works — flip it
      // responsive (Transport.mark_path_responsive).
      this.markPathResponsive(receipt.destinationHash);
      log(
        "Transport",
        `PROOF validated for ${toHex(packet.destinationHash)} — receipt delivered`,
      );
    } else {
      log(
        "Transport",
        `PROOF validation failed for ${toHex(packet.destinationHash)}`,
        LogLevel.WARNING,
      );
    }
  }

  // -----------------------------------------------------------------------
  // Path requests (SPEC.md §7.1 / §7.2 — leaf minimum)
  // -----------------------------------------------------------------------

  /**
   * Lazily computes and caches the well-known `rnstransport.path.request`
   * destination hash. Every node resolves this identically via the PLAIN
   * recipe (§1.4.3, identity == None), a verified constant
   * `6b9f66014d9853faab220fba47d02761`.
   *
   * @returns {Promise<Uint8Array>}
   * @private
   */
  static _pathRequestDestHashCached = /** @type {Uint8Array|null} */ (null);
  async _pathRequestDestHash() {
    let hash = TransportCore._pathRequestDestHashCached;
    if (!hash) {
      const dest = await Destination.PLAIN(
        TransportCore.PATH_REQUEST_APP_NAME,
        Direction.IN,
      );
      hash = /** @type {Uint8Array} */ (dest.destinationHash);
      TransportCore._pathRequestDestHashCached = hash;
    }
    return hash;
  }

  /**
   * Minimum interval in seconds between *automated* path re-requests for the
   * same destination. User-initiated {@link requestPath} calls are not gated.
   * The reference implementations apply the same discipline only in their
   * automated rediscovery paths.
   */
  static PATH_REQUEST_MIN_INTERVAL_SECS = 20;
  /**
   * Seconds after which a `path?`-request timestamp is forgotten. Bounds the
   * waiting-request exemption window for held announces.
   */
  static PATH_REQUEST_GATE_TIMEOUT_SECS = 120;

  // ---- RNS 1.6.0 network stamps (phased rollout upstream) ----

  /**
   * Whether stamps on announces and path requests are checked and validated
   * (`Transport.STAMPS_ENABLED`, upstream 1.6.0 default: on). Checking never
   * rejects traffic. It parses and verifies stamps, and records stamp metadata.
   */
  static STAMPS_ENABLED = true;
  /**
   * Whether announce and path-request stamp requirements are enforced
   * (`Transport.STAMPS_ENFORCED`, upstream default: on since 1.6.2).
   * Unstamped or under-stamped announces and path requests are dropped when
   * true.
   */
  static STAMPS_ENFORCED = true;
  /**
   * Whether link-request stamp requirements are enforced
   * (`Transport.LR_STAMPS_ENFORCED`, upstream default: on since 1.6.2).
   * Under-stamped link requests are rejected when true.
   */
  static LR_STAMPS_ENFORCED = true;
  /**
   * Whether announces emitted by this instance carry destination stamps
   * (`Transport.STAMP_DESTINATIONS`, upstream default: on since 1.6.1).
   * First announce per destination mines a one-shot 25.0-value stamp
   * (`DESTINATION_VALUE`), which is reused for every subsequent announce.
   */
  static STAMP_DESTINATIONS = true;
  /**
   * Whether path requests emitted by this instance carry stamps
   * (`Transport.STAMP_PRS`, upstream default: on since 1.6.1).
   */
  static STAMP_PATH_REQUESTS = true;
  /**
   * Whether link requests emitted by this instance are stamped
   * (`Transport.STAMP_LRS`, upstream default: on). A stamp is only produced
   * when the destination announced a link cost (or
   * {@link TransportCore.ALWAYS_STAMP_LINK_REQUESTS} is set).
   */
  static STAMP_LINK_REQUESTS = true;
  /**
   * Stamp link requests even when the destination announced no cost
   * (`Transport.ALWAYS_STAMP_LRS`, upstream default: on since 1.6.2).
   */
  static ALWAYS_STAMP_LINK_REQUESTS = true;
  /**
   * Whether a non-path-response announce whose whole-second timebase is not
   * newer than the destination's last emission is deferred (RNS 1.6.2,
   * Python `Destination._announce`: deferred once by 2.5 s, dropped if still
   * the same second). Transit relays order path table replacements by the
   * timebase, so a same-second announce is useless airtime.
   */
  static THROTTLE_TIMEBASE_ANNOUNCES = true;
  /**
   * Required link request stamp cost when a destination announced none
   * (`Transport.LR_COST`).
   */
  static LR_COST = DEFAULT_LR_COST;
  /**
   * Global hard cap on signaled link request costs, separate from the
   * detached-stamp cost cap (`Transport.LINK_COST_CAP` = 40).
   */
  static LINK_COST_CAP = 40;
  /**
   * Default required announce stamp cost when no interface- or
   * destination-specific value applies (`Transport.DESTINATION_COST`).
   */
  static DESTINATION_COST = DEFAULT_DESTINATION_COST;
  /**
   * Target stamp value for emitted announces (`Transport.DESTINATION_VALUE`).
   */
  static DESTINATION_VALUE = DEFAULT_DESTINATION_VALUE;
  /**
   * Required path request stamp cost (`Transport.PR_COST`).
   */
  static PR_COST = DEFAULT_PR_COST;
  /**
   * Target stamp value for emitted path requests (`Transport.PR_VALUE`).
   */
  static PR_VALUE = DEFAULT_PR_VALUE;
  /** Seconds before an in-flight link request stamp job gives up
   * (`Transport.LINK_STAMP_TIMEOUT`). */
  static LINK_STAMP_TIMEOUT = 15;
  /** Seconds before an in-flight path request stamp job gives up
   * (`Transport.PR_STAMP_TIMEOUT`). */
  static PR_STAMP_TIMEOUT = 15;

  /**
   * Recalls the last-heard announce stamp value for a destination
   * (Python `Identity.recall_stamp_value`), or `null` when unknown or the
   * announce carried no stamp.
   * @param {Uint8Array} destinationHash
   * @returns {Promise<number|null>}
   */
  async recallStampValue(destinationHash) {
    const entry = this.caches.knownDestinations.get(toHex(destinationHash));
    return entry?.stampValue ?? null;
  }

  /**
   * Recalls the link request stamp cost a destination announced
   * (Python `Identity.recall_link_cost`), or `null` when it announced none.
   * Callers planning outbound link requests mine a stamp meeting this cost.
   * @param {Uint8Array} destinationHash
   * @returns {Promise<number|null>}
   */
  async recallLinkCost(destinationHash) {
    const entry = this.caches.knownDestinations.get(toHex(destinationHash));
    return entry?.linkCost ?? null;
  }

  /**
   * Recalls the app_data of the last-heard announce for a destination, or
   * `null` when it is unknown or the announce carried none. RFed reads a
   * node's stamp cost, protocol version and backup flag from here (RFed §2,
   * §4.2), as LXMF reads a stamp cost from an announce.
   *
   * @param {Uint8Array} destinationHash
   * @returns {Promise<Uint8Array|null>}
   */
  async recallAnnounceAppData(destinationHash) {
    const entry = this.caches.knownDestinations.get(toHex(destinationHash));
    return entry?.appData ?? null;
  }

  /**
   * The transport instance identity hash used for the `transport_id` slot of
   * emitted path requests. Python's `Transport.identity` is a persisted node
   * identity, while ours is an ephemeral per-instance value. On a leaf node the
   * slot is only consulted by transport nodes for path invalidation, so
   * stability across restarts is not load-bearing. Persisted transport
   * identities can be injected here once identity lifecycle lands in core.
   * @type {Uint8Array|null}
   */
  _transportIdentityHash = null;

  get transportIdentityHash() {
    if (!this._transportIdentityHash) {
      this._transportIdentityHash = Identity.getRandomHash();
    }
    return this._transportIdentityHash;
  }

  /**
   * Per-material cache of emitted path request stamps (Python
   * `Transport.pr_stamp_cache`), keyed by hex(`dest_hash ‖ tag`).
   * @type {Map<string, Uint8Array>}
   */
  prStampCache = new Map();

  /**
   * Returns the cached path request stamp for a material, or generates one at
   * `PR_VALUE` (Python `Transport.stamp_path_request`: `generate_stamp(
   * material, stamp_cost=PR_VALUE, expand_rounds=0,
   * size=Identity.STAMPLENGTH)`). Mining runs through the installed stamp
   * engine, off the calling thread. Stamps are one-shot per path request tag,
   * so the cache only helps retries of the same tag.
   * @param {Uint8Array} destinationHash
   * @param {Uint8Array} tag
   * @returns {Promise<Uint8Array|null>} 14-byte stamp, or null on failure.
   */
  async stampPathRequest(destinationHash, tag) {
    const material = concatBytes(destinationHash, tag);
    const key = toHex(material);
    let stamp = this.prStampCache.get(key) ?? null;
    if (!stamp) {
      const generated = await generateStamp(material, TransportCore.PR_VALUE, {
        expandRounds: 0,
        size: STAMP_LENGTH,
      });
      if (!generated) return null;
      [stamp] = generated;
      this.prStampCache.set(key, stamp);
      while (this.prStampCache.size > 256) {
        const oldest = this.prStampCache.keys().next().value;
        if (oldest === undefined) break;
        this.prStampCache.delete(oldest);
      }
    }
    return stamp;
  }

  /**
   * Sends a `path?` request for a destination we have no route to (§7.1).
   *
   * RNS 1.6.0 form: `target_dest_hash(16) || transport_id(16) || tag(16)`
   * (48 bytes). Path requests always carry the requesting transport's id
   * from this version on. When `STAMP_PATH_REQUESTS` is on, a 16-byte stamp
   * extension (`[0xC1][0x00] ‖ stamp(14)`) mined at `PR_VALUE` is appended
   * (64 bytes). The tag makes the request unique enough for relay dedup
   * (§7.2.2). A fresh random tag is drawn per request so re-requests for the
   * same destination are not suppressed as duplicates.
   *
   * Not rate-limited per se, so automated callers must use
   * {@link requestPathAuto}, which enforces the `PATH_REQUEST_MIN_INTERVAL_SECS` minimum
   * interval per destination.
   *
   * @param {Uint8Array} destinationHash - 16-byte destination to discover.
   */
  async requestPath(destinationHash) {
    if (!destinationHash || destinationHash.length !== 16) {
      throw new Error("requestPath requires a 16-byte destination hash");
    }
    const tag = Identity.getRandomHash().slice(0, 16);
    let payload = concatBytes(destinationHash, this.transportIdentityHash, tag);
    if (TransportCore.STAMP_PATH_REQUESTS) {
      const stamp = await this.stampPathRequest(destinationHash, tag);
      if (!stamp) {
        log(
          "Transport",
          `Could not generate path request stamp for ${toHex(destinationHash)}, request emission cancelled`,
          LogLevel.WARNING,
        );
        return;
      }
      const ext = new Uint8Array(PR_EXT_HEADER_LENGTH + STAMP_LENGTH);
      ext[0] = EXT_PAYLOAD_MARKER;
      ext[1] = 0x00;
      ext.set(stamp, 2);
      payload = concatBytes(payload, ext);
    }

    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.PLAIN,
      destinationHash: await this._pathRequestDestHash(),
      transportType: TransportType.BROADCAST,
      contextByte: ContextType.NONE,
      payload,
    });
    log(
      "Transport",
      `Requesting path to ${toHex(destinationHash)}`,
      LogLevel.DEBUG,
    );
    // §Egress tracking: each interface this PR leaves on records a sample for
    // outgoing-PR frequency statistics.
    for (const iface of this.interfaces) {
      iface.sentPathRequest?.();
    }
    this.broadcast(packet);
    // §Transport.path_requests: remember when we last asked for this
    // destination — feeds the PATH_REQUEST_MIN_INTERVAL_SECS gate in requestPathAuto.
    this.pathRequests.set(toHex(destinationHash), Date.now() / 1000);
    // §In-flight path requests: this PR is now outstanding and unanswered.
    // Cleared by a matching announce (or the sweep, at
    // PATH_REQUEST_GATE_TIMEOUT_SECS). Feeds the held-announce waiting-request
    // exemption — an announce for a dest we asked about must never be held.
    this.inflightPathRequests.set(toHex(destinationHash), Date.now() / 1000);
    this._ensureSweep();
  }

  /**
   * Automated path (re-)request with the reference implementations' rediscovery
   * discipline: skipped entirely while a usable path is already known, and
   * rate-limited to one request per {@link TransportCore.PATH_REQUEST_MIN_INTERVAL_SECS}
   * seconds per destination. Use for machine-triggered re-discovery (link
   * failures, delivery retries), and user-initiated discovery uses
   * {@link requestPath} directly.
   *
   * @param {Uint8Array} destinationHash - 16-byte destination to discover.
   * @returns {Promise<boolean>} Whether a request was actually sent.
   */
  async requestPathAuto(destinationHash) {
    if (!destinationHash || destinationHash.length !== 16) return false;
    // Skip while a *usable* path is known. A route marked UNRESPONSIVE by a
    // failed proof/link attempt is not usable: request a fresh path so the
    // response announce rebuilds the route (the reference's rediscovery
    // discipline and LXMF's "link was never activated, retrying path request").
    if (
      this.hasPath(destinationHash) &&
      !this.pathIsUnresponsive(destinationHash)
    ) {
      return false;
    }
    const destHex = toHex(destinationHash);
    const last = this.pathRequests.get(destHex) ?? 0;
    if (
      Date.now() / 1000 - last <
      TransportCore.PATH_REQUEST_MIN_INTERVAL_SECS
    ) {
      return false;
    }
    await this.requestPath(destinationHash);
    return true;
  }

  /**
   * Handles an inbound `path?` request (§7.2) for the leaf minimum (branch 1):
   *
   *   - parse `target_dest_hash` and `tag_bytes` (length-detected per §7.2.1),
   *   - drop tagless requests,
   *   - dedup on `(target, tag)` so retransmits do not storm (§7.2.2),
   *   - if the target is one of our own local destinations, answer with a
   *     path-response announce (§7.2.4).
   *
   * Transport-mode branches (answer on behalf of a remote destination via the
   * path table, recursive discovery) are out of scope for a leaf.
   *
   * @param {import("../core/packet.js").Packet} packet
   * @param {import("../interfaces/base.js").Interface|null} receivingInterface
   * @private
   */
  async _handlePathRequest(packet, receivingInterface) {
    const data = packet.payload;
    const DL = Identity.TRUNCATED_HASH_LENGTH;

    // RNS 1.6.0 wire formats (Python `Transport.parse_path_request` + the
    // inbound size gate):
    //   stamped  64 B: dest_hash(16) | transport_id(16) | tag(16) | ext(16)
    //   normal   48 B: dest_hash(16) | transport_id(16) | tag(16)
    //   legacy   32 B: dest_hash(16) | tag(16)        (pre-1.6.0, transition)
    // Anything else is a protocol violation; fewer than 16 bytes is dropped.
    /** @type {Uint8Array} */
    let targetHash;
    /** @type {Uint8Array} */
    let tagBytes;
    /** @type {Uint8Array|null} */
    let extPayload = null;

    if (data.length < DL) return; // malformed

    if (data.length > 64) {
      return receivingInterface?.protocolViolation?.(
        `Excessive path request size of ${data.length} bytes`,
      );
    }

    if (data.length === 64) {
      // Stamped 1.6.0+ format (dst_hash|tid|tag|ext)
      targetHash = data.slice(0, DL);
      tagBytes = data.slice(DL * 2, DL * 3);
      extPayload = data.slice(DL * 3);
    } else if (data.length === 48) {
      // 1.6.0 transport-ID format (dst_hash|tid|tag); the requesting
      // transport instance id (data[DL:DL*2]) is only consulted by
      // transport nodes for path invalidation — leaves ignore it.
      targetHash = data.slice(0, DL);
      tagBytes = data.slice(DL * 2, DL * 3);
    } else if (data.length === 32) {
      // Legacy pre-1.6.0 format without transport ID (dst_hash|tag)
      targetHash = data.slice(0, DL);
      tagBytes = data.slice(DL);
    } else {
      // §7.2.1 note 1: tagless requests (exactly 16 bytes) are dropped;
      // any other non-canonical size is a protocol violation.
      if (data.length === DL) {
        log("Transport", "Dropping tagless path request", LogLevel.DEBUG);
        return receivingInterface?.protocolViolation?.("Tagless path request");
      }
      return receivingInterface?.protocolViolation?.(
        `Invalid path request size ${data.length}`,
      );
    }

    // §Ingress control: every PR with a parseable tag counts toward the
    // receiving interface's PR-frequency window — including duplicates, so
    // retransmission floods are visible to the burst detector.
    receivingInterface?.receivedPathRequest?.();

    // §7.2.2 dedup on unique_tag = target || tag.
    const uniqueTag = toHex(targetHash) + toHex(tagBytes);
    if (this.discoveryPrTags.has(uniqueTag)) {
      log("Transport", "Ignoring duplicate path request", LogLevel.DEBUG);
      return;
    }
    this.discoveryPrTags.add(uniqueTag);
    while (this.discoveryPrTags.size > this.maxPrTags) {
      const oldest = this.discoveryPrTags.values().next().value;
      if (oldest === undefined) break;
      this.discoveryPrTags.delete(oldest);
    }

    // RNS 1.6.0 — path request stamps (Python validate_pr_stamp). The stamp
    // material is `dest_hash ‖ tag`, hashed directly; the required value is
    // the receiving interface's `pr_cost` or the transport default
    // (`PR_COST` 15.8). Non-enforcing (upstream 1.6.0): invalid or missing
    // stamps are logged but the request is still answered; enforcement
    // drops when `STAMPS_ENFORCED` flips on.
    if (TransportCore.STAMPS_ENABLED) {
      let stampOk = false;
      if (extPayload) {
        if (extPayload[0] === EXT_PAYLOAD_MARKER) {
          const requiredValue =
            /** @type {any} */ (receivingInterface)?.prCost ??
            TransportCore.PR_COST;
          const stamp = extPayload.slice(PR_EXT_HEADER_LENGTH);
          if (stamp.length !== STAMP_LENGTH) {
            stampOk = false;
          } else {
            const material = concatBytes(targetHash, tagBytes);
            stampOk = await stampValid(stamp, requiredValue, material);
            if (!stampOk) {
              const achieved = await stampValue(material, stamp);
              log(
                "Transport",
                extPayload[1] === 0xff
                  ? `Lenient-relayed path request for ${toHex(targetHash)} with insufficient stamp value ${achieved}`
                  : `Invalid or insufficient (v:${achieved}) path request stamp for ${toHex(targetHash)}`,
                LogLevel.DEBUG,
              );
            }
          }
        } else {
          log(
            "Transport",
            `Unrecognized stamp payload in path request for ${toHex(targetHash)}`,
            LogLevel.DEBUG,
          );
        }
      } else {
        log(
          "Transport",
          `Unstamped path request for ${toHex(targetHash)}`,
          LogLevel.EXTREME,
        );
      }
      if (!stampOk && TransportCore.STAMPS_ENFORCED) return;
    }

    // §Ingress burst control (the reference demotes these to a lowest-priority
    // bounded ingress queue, dropping on overflow; we process inbound inline,
    // so the equivalent is a silent drop). A latched burst burns the tag too,
    // but client retries draw fresh random tags and are unaffected.
    if (receivingInterface?.shouldIngressLimitPr?.()) {
      receivingInterface.prBurstDrops += 1;
      log(
        "Transport",
        `Dropping path request during PR ingress burst on ${receivingInterface.name}`,
        LogLevel.DEBUG,
      );
      return;
    }

    const targetHex = toHex(targetHash);
    log("Transport", `Path request for ${targetHex}`, LogLevel.DEBUG);

    // §7.2.3 branch 1: if we own the target, answer with a path-response announce.
    if (this.localDestinations.has(targetHex)) {
      const dest = this.localDestinations.get(targetHex);
      if (dest.identity) {
        await dest.announcePathResponse(tagBytes);
        log("Transport", `Answered path request for ${targetHex}`);
      }
    }
    // Branch 5 (leaf, no path known for a dest we don't own): drop silently.
  }

  /**
   * @param {import("../core/packet.js").Packet} packet
   * @param {import("../interfaces/base.js").Interface|null} sourceInterface
   */
  broadcast(packet, sourceInterface = null) {
    // §Egress tracking: the outgoing-announce frequency feeds the rnstatus
    // stats surface and, later, the announce-rate-table work (#31 step 6).
    if (packet.packetType === PacketType.ANNOUNCE) {
      for (const iface of this.interfaces) {
        if (iface !== sourceInterface) iface.sentAnnounce?.();
      }
    }
    for (const iface of this.interfaces) {
      if (iface === sourceInterface || !iface._packetWriter) continue;

      // Write the Packet object directly. The interface's Framer turns it into bytes.
      iface._packetWriter.write(packet).catch((/** @type {Error} */ err) => {
        log(
          "Transport",
          `[!] Broadcast failed on ${iface.name}: ${err}`,
          LogLevel.ERROR,
        );
      });
    }
  }

  /**
   * Sends a packet toward its destination (§Transport.outbound).
   *
   * For routable destination types (SINGLE / LINK) with a known path, the
   * packet is sent on the interface the path was learned through. When the
   * destination is more than one hop away it is inserted into transport:
   * rewritten to HEADER_2 with `transport_type = TRANSPORT` and the next hop's
   * address as the transportId, so transit nodes can carry it hop-by-hop. A
   * one-hop destination is transmitted as-is. PLAIN/GROUP destinations and
   * anything with no known path fall back to the default interface (the leaf
   * broadcast fallback).
   *
   * The packet hash / receipt are computed from the logical (HEADER_1) packet
   * before any transport rewriting, so the PROOF returning over the reverse
   * path resolves against the right hash.
   *
   * @param {import("../core/packet.js").Packet} packet
   * @param {Uint8Array|null} [linkId] When set, hand the packet to the named
   *   active link instead of routing by destination.
   * @returns {Promise<import("../core/packet_receipt.js").PacketReceipt|null>}
   *   The tracked proof receipt for an opportunistic CTX_NONE DATA packet
   *   (awaitable via {@link import("../core/packet_receipt.js").PacketReceipt#whenSettled}),
   *   or `null` for any other packet (link DATA, announces, and more).
   */
  async sendPacket(packet, linkId = null) {
    // §RNS 1.5.0: a packet whose hop count has already reached PATHFINDER_M
    // (128) is invalid and must not be sent. Matches the receive-side guard
    // in Packet.deserialize.
    if ((packet.hops ?? 0) >= PATHFINDER_M) {
      log(
        "Transport",
        `Refusing to send packet with excessive hop count ${packet.hops ?? 0}`,
        LogLevel.DEBUG,
      );
      return null;
    }
    const destHex = toHex(packet.destinationHash);
    const packetHash = await packet.getHash();
    log("Transport", `Send ${toHex(packetHash)} to ${destHex}`);

    if (linkId) {
      const linkHex = toHex(linkId);
      const link = this.activeLinks.get(linkHex);
      if (!link) {
        throw new Error(`Link ${linkHex} is not available`);
      }
      await link.send(packet);
      return null;
    }

    // PLAIN/GROUP destinations are always broadcast; announces never reach
    // here. Everything else is routable via the path table.
    const routable =
      packet.packetType !== PacketType.ANNOUNCE &&
      packet.destinationType !== DestType.PLAIN &&
      packet.destinationType !== DestType.GROUP;
    let route = routable
      ? this.routingTable.getRoute(packet.destinationHash)
      : undefined;

    // §7 path-health: a route marked UNRESPONSIVE by a failed proof/link
    // attempt is a confirmed-dead path — routing more packets into it just
    // blackholes them while `hasPath()` stays true, so nothing ever
    // re-solicits. Expire it (the leaf counterpart of the reference's
    // `expire_path`, which its jobs-loop link check and LXMF invoke after
    // failed delivery attempts) so this send degrades to the leaf broadcast
    // below and a fresh `path?` request or announce can rebuild the route.
    if (route && route.state === PathState.UNRESPONSIVE) {
      log(
        "Transport",
        `Expiring unresponsive path to ${destHex} before send`,
        LogLevel.DEBUG,
      );
      this.routingTable.expireRoute(packet.destinationHash);
      route = undefined;
    }

    // The egress interface for a known path: the interface it was learned
    // through, or the default interface for a hydrated (#16) entry until a
    // fresh announce re-associates it.
    const egress = route?.interface ?? this.defaultInterface;

    // Interface lifecycle: a route whose learning interface has no live
    // packet writer cannot carry traffic — a hydrated (#16) entry whose
    // interface never re-associated (the fallback default interface may be a
    // writer-less parent like the AutoInterface root, which spawned peers,
    // not the parent, do the transmitting for), or an interface mid-reconnect
    // between writer generations. Like the UNRESPONSIVE case above, expire it
    // so `hasPath()` stops reporting a dead path, this send degrades to the
    // leaf fallback, and a fresh `path?` request or announce can rebuild the
    // route — instead of failing with an opaque "has no packet writer" error.
    if (route && !egress?._packetWriter) {
      log(
        "Transport",
        `Expiring path to ${destHex}: no usable egress interface`,
        LogLevel.DEBUG,
      );
      this.routingTable.expireRoute(packet.destinationHash);
      route = undefined;
    }

    if (route) {
      // §Transport.outbound: send on the interface the path was learned
      // through, injecting transport headers when >1 hop away.
      if (route.hops > 1 && packet.headerType === HeaderType.HEADER_1) {
        const injected = new Packet({
          headerType: HeaderType.HEADER_2,
          hops: packet.hops,
          transportType: TransportType.TRANSPORT,
          destinationType: packet.destinationType,
          packetType: packet.packetType,
          contextFlag: packet.contextFlag,
          destinationHash: packet.destinationHash,
          contextByte: packet.contextByte,
          payload: packet.payload,
          transportId: route.nextHop,
        });
        await this._transmit(egress, injected);
      } else {
        // Direct (1 hop) or already in transport: transmit unchanged.
        await this._transmit(egress, packet);
      }
      route.timestamp = Date.now();
    } else if (
      packet.destinationType === DestType.LINK &&
      this.activeLinks.get(destHex)?.attachedInterface
    ) {
      // §Transport._outbound: with no path-table entry for the link id, a
      // LINK-destination packet goes out over the link's attached interface —
      // the return path captured at handshake (LINKREQUEST on the responder,
      // LRPROOF on the initiator). This keeps a node serving several clients
      // replying to each over its own connection instead of the current
      // default interface.
      await this._transmit(
        this.activeLinks.get(destHex).attachedInterface,
        packet,
      );
    } else if (this.defaultInterface && this.defaultInterface._packetWriter) {
      // No known path: broadcast on the default interface (leaf fallback).
      await this.defaultInterface._packetWriter.write(packet);
    } else {
      throw new Error(`No route to host: ${destHex}`);
    }

    // §16 persistence: a routable send to a real (non-link) destination means
    // we're communicating with it — remember its identity/ratchet/path across
    // restarts. Link DATA is addressed to link_id (held in activeLinks), so its
    // peer is already covered by the originating LINKREQUEST send.
    if (routable && !this.activeLinks.has(destHex)) {
      this.persistor?.markContacted(packet.destinationHash);
    }

    // §6.5: track a PacketReceipt for opportunistic CTX_NONE DATA so the
    // receiver's PROOF can resolve it. Link DATA proofs are always explicit
    // and resolved on the link itself, so they are excluded here.
    if (
      packet.packetType === PacketType.DATA &&
      packet.contextByte === ContextType.NONE
    ) {
      const receipt = new PacketReceipt(packetHash, packet.destinationHash, {
        // §7 path-health: a proof that never arrives means the path is dead —
        // mark it unresponsive so announce ingestion will try an alternative
        // (Transport.mark_path_unresponsive on receipt timeout).
        failed: (r) => {
          this.markPathUnresponsive(r.destinationHash);
        },
      });
      // §Bitrate-adaptive timeout: a slow next hop gets a proportionally
      // longer proof wait.
      receipt.startTimeout(this.firstHopTimeout(packet.destinationHash) * 1000);
      this.trackReceipt(receipt);
      return receipt;
    }
    return null;
  }

  /**
   * Writes a packet to an interface's outbound framer.
   * @param {import("../interfaces/base.js").Interface|null} iface
   * @param {import("../core/packet.js").Packet} packet
   * @private
   */
  async _transmit(iface, packet) {
    if (!iface || !iface._packetWriter) {
      throw new Error(
        `Interface ${iface?.name ?? "unknown"} has no packet writer`,
      );
    }
    await iface._packetWriter.write(packet);
  }

  /**
   * Whether a path is currently known for the destination.
   * @param {Uint8Array} destinationHash
   * @returns {boolean}
   */
  hasPath(destinationHash) {
    return this.routingTable.hasRoute(destinationHash);
  }

  /**
   * The hop count to the destination, or `null` if no path is known.
   * @param {Uint8Array} destinationHash
   * @returns {number|null}
   */
  hopsTo(destinationHash) {
    return this.routingTable.getRoute(destinationHash)?.hops ?? null;
  }

  /**
   * The 16-byte address of the next transport hop toward the destination, or
   * `null` if no path is known. This is the value placed into HEADER_2 when
   * sending.
   * @param {Uint8Array} destinationHash
   * @returns {Uint8Array|null}
   */
  nextHop(destinationHash) {
    return this.routingTable.getRoute(destinationHash)?.nextHop ?? null;
  }

  // -----------------------------------------------------------------------
  // Bitrate-adaptive timeouts + path-health state.
  // -----------------------------------------------------------------------

  /**
   * Whether links we initiate propose the next-hop interface's hardware MTU
   * for discovery (`RNS.Reticulum.LINK_MTU_DISCOVERY`, upstream default: on).
   * With discovery on, a link to a destination whose path egresses through an
   * interface with a known `hwMtu` signals that MTU in the LINKREQUEST, and the
   * responder adopts it and echoes it in the LRPROOF. Off, links always
   * signal the protocol MTU (500).
   */
  static LINK_MTU_DISCOVERY = true;

  /**
   * The hardware MTU of the interface the path to the destination egresses
   * through (Python `Transport.next_hop_interface_hw_mtu`), or `null` when no
   * usable path or no interface MTU is known. Only interfaces that
   * autoconfigure their MTU (or carry a fixed one, for example RNode's 508) expose a
   * value, matching Python's `AUTOCONFIGURE_MTU or FIXED_MTU` gate.
   * @param {Uint8Array} destinationHash
   * @returns {number|null}
   */
  nextHopHwMtu(destinationHash) {
    const iface = this.routingTable.getRoute(destinationHash)?.interface;
    return typeof iface?.hwMtu === "number" && iface.hwMtu > 0
      ? iface.hwMtu
      : null;
  }

  /**
   * The bitrate-adaptive proof timeout for a single hop toward the
   * destination, in seconds.
   * `MTU * (8 / next_hop_bitrate) + DEFAULT_PER_HOP_TIMEOUT_SECS`, falling back to
   * `DEFAULT_PER_HOP_TIMEOUT_SECS` when the route or its interface bitrate is
   * unknown. Used as the proof-wait timeout for an outbound DATA packet.
   * @param {Uint8Array} destinationHash
   * @returns {number} seconds
   */
  firstHopTimeout(destinationHash) {
    const bitrate =
      this.routingTable.getRoute(destinationHash)?.interface?.bitrate;
    if (!bitrate) return DEFAULT_PER_HOP_TIMEOUT_SECS;
    return MTU * (8 / bitrate) + DEFAULT_PER_HOP_TIMEOUT_SECS;
  }

  /**
   * The link-establishment timeout for a destination, in seconds. Combines
   * {@link firstHopTimeout} with a per-hop term: `first_hop_timeout +
   * DEFAULT_PER_HOP_TIMEOUT_SECS * max(1, hops)`, so a slow or multi-hop path gets
   * a proportionally longer handshake wait.
   * @param {Uint8Array} destinationHash
   * @returns {number} seconds
   */
  establishmentTimeout(destinationHash) {
    const hops = this.routingTable.getRoute(destinationHash)?.hops ?? 1;
    return (
      this.firstHopTimeout(destinationHash) +
      DEFAULT_PER_HOP_TIMEOUT_SECS * Math.max(1, hops)
    );
  }

  /**
   * Extra slack (seconds) to allow for a link proof transiting a given
   * interface: `(8 / bitrate) * MTU`. Returns 0 when the interface bitrate is
   * unknown.
   * @param {import("../interfaces/base.js").Interface|null} iface
   * @returns {number}
   */
  extraLinkProofTimeout(iface) {
    if (!iface?.bitrate) return 0;
    return (8 / iface.bitrate) * MTU;
  }

  /**
   * The bitrate of the slowest currently-online interface, in bits/s, or
   * `null` when no online interface reports a usable bitrate.
   *
   * The reference implementations cache this from their transport jobs loop,
   * but JS has no jobs loop on the leaf path, so this is computed on read by
   * iterating the live interface set, which is cheap (the set is walked by
   * {@link prioritizeInterfaces} already) and never stale. Add/remove and
   * online transitions are already reflected through `addInterface` /
   * `removeInterface` / the `closed` event wiring, so no extra listeners are
   * needed.
   * @returns {number|null}
   */
  get lowestInterfaceBitrate() {
    let min = Infinity;
    for (const iface of this.interfaces) {
      if (
        iface.online &&
        typeof iface.bitrate === "number" &&
        iface.bitrate > 0 &&
        iface.bitrate < min
      ) {
        min = iface.bitrate;
      }
    }
    return min === Infinity ? null : min;
  }

  /**
   * A full round trip for an MTU on the slowest currently-online interface,
   * plus per-hop grace:
   * `2 * (MTU * 8 / max(lowest_bitrate, MINIMUM_BITRATE)) +
   * DEFAULT_PER_HOP_TIMEOUT_SECS`, or `0` when no online interface bitrate is known.
   *
   * Used where the relevant medium is not a single known next hop but "whatever
   * the network can reach us over", most notably path-request and discovery
   * deadlines. Complements the next-hop-based {@link firstHopTimeout}.
   * @returns {number} seconds
   */
  mediumPathTimeout() {
    const lowest = this.lowestInterfaceBitrate;
    if (!lowest) return 0;
    const rate = Math.max(lowest, MINIMUM_BITRATE);
    return 2 * ((MTU * 8) / rate) + DEFAULT_PER_HOP_TIMEOUT_SECS;
  }

  /**
   * Marks the path to a destination responsive, because a proof or link just succeeded.
   * No-op if no route is known.
   * @param {Uint8Array} destinationHash
   * @returns {boolean}
   */
  markPathResponsive(destinationHash) {
    return this.routingTable.markState(destinationHash, PathState.RESPONSIVE);
  }

  /**
   * Marks the path to a destination unresponsive, because a proof or link timed out.
   * Subsequent announce ingestion will try an alternative path via the
   * `pathIsUnresponsive` gate.
   * @param {Uint8Array} destinationHash
   * @returns {boolean}
   */
  markPathUnresponsive(destinationHash) {
    return this.routingTable.markState(destinationHash, PathState.UNRESPONSIVE);
  }

  /**
   * Resets the path state to unknown.
   * @param {Uint8Array} destinationHash
   * @returns {boolean}
   */
  markPathUnknown(destinationHash) {
    return this.routingTable.markState(destinationHash, PathState.UNKNOWN);
  }

  /**
   * Whether the path was marked unresponsive by a failed attempt.
   * @param {Uint8Array} destinationHash
   * @returns {boolean}
   */
  pathIsUnresponsive(destinationHash) {
    return this.routingTable.pathIsUnresponsive(destinationHash);
  }

  /**
   * Forgets the path to a destination, for example on link teardown.
   * @param {Uint8Array} destinationHash
   * @returns {boolean}
   */
  expirePath(destinationHash) {
    return this.routingTable.expireRoute(destinationHash);
  }

  /**
   * Rewrites the hop count of a known path, used by link path-rebalancing at
   * the terminus. Leaves the next hop, interface and liveness state untouched.
   * @param {Uint8Array} destinationHash
   * @param {number} hops
   * @returns {boolean}
   */
  setPathHops(destinationHash, hops) {
    return this.routingTable.setHops(destinationHash, hops);
  }

  /**
   * Register an aspect-filtered announce handler.
   *
   * Convenience wrapper around the standard EventTarget API that filters
   * announces by destination aspect. Only emits callbacks for announces
   * matching the given `app.aspect`.
   *
   * @param {string} app - App name (for example "rfed")
   * @param {string} aspect - Aspect string (for example "node")
   * @param {Function} callback - Called with announce event detail
   * @returns {Function} Unsubscribe function
   *
   * @example
   * ```js
   * const unsubscribe = rns.transport.onAnnounce("rfed", "node", (detail) => {
   *   console.log("RFed peer announce:", toHex(detail.destinationHash));
   * });
   * // Later: unsubscribe();
   * ```
   */
  onAnnounce(app, aspect, callback) {
    const nameHashPromise = aspectNameHash(`${app}.${aspect}`);

    const handler = async (/** @type {Event} */ event) => {
      const expected = await nameHashPromise;
      const detail =
        /** @type {{nameHash?: Uint8Array, destinationHash: Uint8Array, appData?: Uint8Array}} */ (
          "detail" in event ? event.detail : undefined
        );
      if (detail?.nameHash && bytesEqual(detail.nameHash, expected)) {
        callback(detail);
      }
    };

    this.addEventListener("announce", handler);
    return () => this.removeEventListener("announce", handler);
  }

  /**
   * Returns true when an inbound non-announce packet is a duplicate we have
   * already seen (§Transport.packet_filter, two-set dedup ring). Bypasses contexts that legitimately recur or are dedup'd elsewhere
   * (KEEPALIVE, the RESOURCE / RESOURCE_REQ / RESOURCE_PRF / CACHE_REQUEST /
   * CHANNEL flows). A fresh hash is remembered, and the ring rotates (prev ←
   * current) once {@link packetHashlist} exceeds {@link hashlistMaxsize}/2.
   * @param {Packet} packet
   * @returns {Promise<boolean>} `true` = drop as duplicate.
   * @private
   */
  /**
   * One round of the maintenance sweep: releases **one** held announce per
   * interface (the interface itself enforces the release interval and
   * quiet-frequency gate) and re-injects it into the normal inbound pipeline.
   * The hop count increments again on re-entry, and a re-latched burst
   * simply re-holds it. Also culls `path?`-request timestamps older than
   * {@link TransportCore.PATH_REQUEST_GATE_TIMEOUT_SECS}.
   *
   * Exposed as a method so embedders and tests can drive it deterministically.
   * {@link _ensureSweep} schedules it on a 5 s interval (the reference
   * implementations' interface-jobs cadence).
   * @private
   */
  async _sweepTick() {
    for (const iface of this.interfaces) {
      if (typeof iface.processHeldAnnounces !== "function") continue;
      let packet = null;
      try {
        packet = iface.processHeldAnnounces();
      } catch (/** @type {any} */ e) {
        // An interface's held-announce processing must not take down the
        // sweep — it runs on an interval whose callback discards promises.
        log(
          "Transport",
          `Held-announce processing failed on ${iface.name}: ${e}`,
          LogLevel.ERROR,
        );
        continue;
      }
      if (packet) {
        log(
          "Transport",
          `Releasing held announce for ${toHex(packet.destinationHash)} on ${iface.name}`,
          LogLevel.DEBUG,
        );
        try {
          await this._routeIncomingPacket(packet, iface);
        } catch (/** @type {any} */ e) {
          log(
            "Transport",
            `Held announce re-injection failed: ${e}`,
            LogLevel.ERROR,
          );
        }
      }
    }

    // Cull stale path-request timestamps (jobs-table culling).
    const now = Date.now() / 1000;
    for (const [destHex, t] of this.pathRequests) {
      if (now > t + TransportCore.PATH_REQUEST_GATE_TIMEOUT_SECS) {
        this.pathRequests.delete(destHex);
      }
    }

    // Cull stale in-flight path requests (RNS 1.5.0).
    for (const [destHex, t] of this.inflightPathRequests) {
      if (now > t + TransportCore.PATH_REQUEST_GATE_TIMEOUT_SECS) {
        this.inflightPathRequests.delete(destHex);
      }
    }

    if (
      this._sweepTimer &&
      !this._hasHeldAnnounces() &&
      this.pathRequests.size === 0 &&
      this.inflightPathRequests.size === 0
    ) {
      clearInterval(this._sweepTimer);
      this._sweepTimer = null;
    }
  }

  /** Whether any attached interface currently holds announces. @private */
  _hasHeldAnnounces() {
    for (const iface of this.interfaces) {
      if ((iface.heldAnnounces?.size ?? 0) > 0) return true;
    }
    return false;
  }

  /**
   * Lazily starts the 5 s maintenance sweep ({@link _sweepTick}) while there
   * is held-announce draining or path-request bookkeeping to do, and the tick
   * stops the timer again once idle. The timer is detached (`unref`) where
   * the platform supports it. The reference implementations run these jobs
   * as daemons that never keep the process alive on their own.
   * @private
   */
  _ensureSweep() {
    if (this._sweepTimer) return;
    /** @type {any} */
    const timer = setInterval(() => {
      // _sweepTick is async: an interval callback would discard a rejection
      // from it as unhandled and crash the process.
      this._sweepTick().catch((/** @type {any} */ err) =>
        log("Transport", `Maintenance sweep failed: ${err}`, LogLevel.ERROR),
      );
    }, 5000);
    timer?.unref?.();
    this._sweepTimer = timer;
  }

  /**
   * §Transport.packet_filter: drop a non-announce packet whose hash we have
   * already seen (two-set dedup ring, swapping current for previous once
   * {@link packetHashlist} exceeds {@link hashlistMaxsize}/2). Announces are
   * exempt, because their replay protection is the RoutingTable random_blob check,
   * as are contexts that legitimately recur or carry their own sequencing
   * (resource, channel, and keepalive flows).
   *
   * @param {import("../core/packet.js").Packet} packet
   * @returns {Promise<boolean>}
   * @private
   */
  async _isDuplicate(packet) {
    switch (packet.contextByte) {
      case ContextType.KEEPALIVE:
      case ContextType.RESOURCE:
      case ContextType.RESOURCE_REQ:
      case ContextType.RESOURCE_PRF:
      case ContextType.CACHE_REQUEST:
      case ContextType.CHANNEL:
        return false;
    }
    const hashHex = toHex(await packet.getHash());
    if (
      this.packetHashlist.has(hashHex) ||
      this.packetHashlistPrev.has(hashHex)
    ) {
      return true;
    }
    this.packetHashlist.add(hashHex);
    if (this.packetHashlist.size > this.hashlistMaxsize / 2) {
      this.packetHashlistPrev = this.packetHashlist;
      this.packetHashlist = new Set();
    }
    return false;
  }
}
