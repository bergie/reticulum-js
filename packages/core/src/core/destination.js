/**
 * @file destination.js
 * @description Routing targets (EventTargets)
 */

import {
  exportPublicKey,
  exportRawPrivateKey,
  generateX25519KeyPair,
} from "../crypto/keys.js";
import { Link } from "../transport/link.js";
import { TransportCore } from "../transport/transport.js";
import { bytesEqual, concatBytes, toHex } from "../utils/encoding.js";
import { LogLevel, log } from "../utils/log.js";
import { MicroMsgPack } from "../utils/msgpack.js";
import { generateStamp } from "../utils/stamper.js";
import {
  costToBytes,
  EXT_HEADER_LENGTH,
  EXT_PAYLOAD_LENGTH,
  EXT_PAYLOAD_MARKER,
  quantizeCost,
  STAMP_COST_CAP,
  STAMP_LENGTH,
  stampValue,
} from "../utils/stamps.js";
import { Identity } from "./identity.js";
import {
  ContextType,
  DestType,
  Packet,
  PacketType,
  TransportType,
} from "./packet.js";

/**
 * @enum {number}
 */
export const Direction = {
  IN: 0,
  OUT: 1,
};

/**
 * Authorization modes for a registered REQUEST handler (PROTOCOL-SPEC.md §11.4).
 *
 * Mirrors `RNS.Destination.ALLOW_NONE/ALLOW_ALL/ALLOW_LIST`. The mode is
 * enforced server-side by `Link._authorizeRequest` against the requester's
 * long-term identity (established on the link via `link.identify()`).
 *
 * @enum {number}
 */
export const Allow = {
  /** Reject every request (handler is a stub for testing). */
  NONE: 0x00,
  /** Accept any request that arrives on this Link, regardless of caller. */
  ALL: 0x01,
  /** Accept if and only if the requester has identified, and their identity_hash is in `allowedList`. */
  LIST: 0x02,
};

/**
 * Server-side generator invoked to produce a RESPONSE value
 * (PROTOCOL-SPEC.md §11.2). The value it returns is msgpacked as element [1]
 * of `[request_id, response]`. Returning `null` or `undefined` suppresses the
 * response.
 *
 * @callback RequestGenerator
 * @param {string} path - The registered path string.
 * @param {any} data - The application value from envelope element [2]
 *   (`null` for plain GETs, a `dict` for NomadNet form posts, a `list` for
 *   LXMF `/get` rounds, opaque `Uint8Array` blobs, and more).
 * @param {Uint8Array} requestId - 16-byte truncated hash of the REQUEST packet.
 * @param {import("./identity.js").Identity|null} remoteIdentity - The
 *   requester's long-term identity, set if and only if they called `link.identify()`.
 * @param {number} requestTime - The requester's timestamp (envelope [0]).
 * @param {import("../transport/link.js").Link} link - The link the REQUEST
 *   arrived on. It lets destination-scoped services correlate the link (for example an
 *   LXMF propagation node flagging peer-sync transfers for admission
 *   control).
 * @returns {Promise<any>|any}
 */

/**
 * A registered REQUEST handler (PROTOCOL-SPEC.md §11.3, §11.4).
 *
 * @typedef {object} RequestHandler
 * @property {string} path
 * @property {RequestGenerator} responseGenerator
 * @property {Allow} allow
 * @property {Uint8Array[]} allowedList
 * @property {boolean} autoCompress
 */

/**
 * Builds the 10-byte announce `random_hash` (SPEC.md §4.1):
 *
 * ```
 * random_hash = get_random_hash()[:5] + int(time.time()).to_bytes(5, "big")
 * ```
 *
 * The trailing 5 bytes are a big-endian uint40 of Unix seconds. Transit relays
 * read `random_hash[5:10]` via `timebase_from_random_blob` for path-table
 * replacement ordering (§4.5 step 6.3): only newer-emitted announces can
 * refresh a cached path. Emitting 10 fully-random bytes (the microReticulum
 * bug, §9.10) makes announces appear "far-future" and freezes the path table
 * against fresher entries from real-timestamped peers.
 *
 * @param {Uint8Array} randomBytes - Fresh random bytes. Only the first 5 are used.
 * @param {number} timestampSec - Unix seconds to embed in the trailing 5 bytes.
 * @returns {Uint8Array} 10-byte announce `random_hash`.
 */
export function createAnnounceRandomHash(randomBytes, timestampSec) {
  if (!Number.isInteger(timestampSec) || timestampSec < 0) {
    throw new RangeError(
      `announce timestamp must be a non-negative integer, got ${timestampSec}`,
    );
  }
  if (timestampSec > 0xffffffffff) {
    throw new RangeError(
      `announce timestamp ${timestampSec} does not fit in a uint40`,
    );
  }
  const out = new Uint8Array(10);
  out.set(randomBytes.subarray(0, 5), 0);
  // Encode the timestamp as a 5-byte big-endian uint40 by writing it into the
  // low 5 bytes of an 8-byte big-endian uint64. The value always fits (validated
  // above), so the top 3 bytes are zero and subarray(3) yields exactly the 5
  // bytes a receiver reconstructs via int.from_bytes(blob[5:10], "big").
  const buffer = new ArrayBuffer(8);
  new DataView(buffer).setBigUint64(0, BigInt(timestampSec), false);
  out.set(new Uint8Array(buffer).subarray(3), 5);
  return out;
}

/**
 * Value-equality for optional app_data blobs (both null, or equal bytes).
 *
 * @param {Uint8Array|null} a
 * @param {Uint8Array|null} b
 * @returns {boolean}
 */
function appDataEquals(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return bytesEqual(a, b);
}

/**
 * An identity learned from a validated announce, cached in a transport's
 * instance-scoped `IdentityCache` (the JS analog of microReticulum's
 * `Persistence::IdentityEntry`).
 *
 * @typedef {Object} KnownDestination
 * @property {number} timestamp Unix seconds of the last validated announce.
 * @property {Uint8Array} packetHash Hash of the last validated announce packet.
 * @property {Uint8Array} publicKey The 64-byte public key (X25519 ‖ Ed25519).
 * @property {Uint8Array|null} appData App-specific announce metadata, if any.
 * @property {Uint8Array|null} [stamp] RNS 1.6.0 announce stamp, when the
 *   announce carried a valid 14-byte stamp in its extension payload.
 * @property {number|null} [stampValue] The stamp's achieved fractional value.
 * @property {number|null} [linkCost] The signaled link request stamp cost
 *   (`lr_cost`). Callers that plan outbound links recall this via
 *   `Transport.recallLinkCost`.
 */

/**
 * Dispatched on a {@link Destination} each time one of its announces actually
 * goes on air, after the announce packet has been handed to the interface
 * layer for broadcast. Covers manual `announce()` calls, `path?` answers and
 * periodic re-announce ticks alike. Announces that were dropped before
 * broadcast (failed transmission, stale in-flight straggler) do not emit it.
 *
 * @event Destination#announced
 * @type {CustomEvent}
 * @property {Object} detail
 * @property {Uint8Array} detail.destinationHash This destination's hash.
 * @property {number} detail.contextByte The announce packet's context byte
 *   (`NONE` for regular/periodic announces, `PATH_RESPONSE` for `path?`
 *   answers).
 */

/**
 * Represents a Reticulum destination: an addressable endpoint that can
 * announce, receive packets, encrypt/decrypt, and establish Links.
 * @extends EventTarget
 */
export class Destination extends EventTarget {
  /**
   * Default ratchet rotation interval (Destination.RATCHET_INTERVAL = 30 min).
   * A destination with ratchets enabled rotates its key at most this often.
   */
  static RATCHET_INTERVAL_MS = 30 * 60 * 1000;
  /** Maximum number of retained ratchet keys for decryption tolerance. */
  static MAX_RATCHETS = 512;
  /**
   * How long a learned peer ratchet stays valid, in milliseconds (default 30
   * days). Mirrors `RNS.Identity.RATCHET_EXPIRY`. Past this a peer ratchet is
   * dropped and the long-term key is used until a fresh announce arrives.
   */
  static RATCHET_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

  /**
   * Default periodic re-announce interval. There is no protocol-mandated
   * default for application destinations. The reference implementations'
   * transport-internal management announce cadences (2 h) and
   * interface-discovery cadences (6 h) are not what end-user destinations
   * announce at.
   * PROTOCOL-SPEC.md §9.7 recommends 30 to 60 min for a desktop client and notes
   * Sideband emits roughly every 30 min. 30 min keeps cached mesh paths fresh
   * against transit-relay TTLs without dominating airtime.
   */
  static DEFAULT_ANNOUNCE_INTERVAL_MS = 30 * 60 * 1000;

  /**
   * Floor below which a requested interval is clamped. PROTOCOL-SPEC.md §9.7
   * says to avoid intervals under 60 s, because short intervals trigger ingress
   * rate limiting (§4.5 step 8) and burn ratchet-ring slots without benefit.
   * Sub-minute intervals are
   * clamped to this value with a warning rather than rejected outright.
   */
  static MIN_ANNOUNCE_INTERVAL_MS = 60 * 1000;

  /**
   * Low-level constructor. Prefer the static factories (`Destination.IN`,
   * `Destination.OUT`, etc.) which also compute the destination hashes.
   * @param {string} name - The application name.
   * @param {Direction} direction - The direction of this destination.
   * @param {DestType} type - The type of this destination.
   * @param {Identity|null} identity - The identity associated with this destination.
   * @param {import("../core/reticulum.js").Reticulum|null} interfaceLayer - An object that manages destinations and dispatches link requests.
   */
  constructor(name, direction, type, identity = null, interfaceLayer = null) {
    super();
    this.name = name;
    this.direction = direction;
    this.type = type;
    this.identity = identity;
    this.interfaceLayer = interfaceLayer;
    /** @type {Uint8Array|null} */
    this.destinationHash = null;
    /** @type {Uint8Array|null} */
    this.nameHash = null;
    /**
     * Registered REQUEST handlers keyed by hex(`SHA-256(path)[:16]`)
     * (PROTOCOL-SPEC.md §11.3). The path string itself is never sent on the
     * wire, only its 16-byte truncated hash, so a client must already know
     * the path to fetch the resource at it.
     * @type {Map<string, RequestHandler>}
     */
    this.requestHandlers = new Map();

    /**
     * Per-destination `app_data` override (§4.5). When set it takes precedence
     * over `identity.appData` in announces, so destinations sharing an identity
     * (for example `lxmf.delivery` and `lxmf.propagation`) can each advertise their
     * own app_data.
     * @type {Uint8Array|null}
     */
    this.appData = null;

    // §7.4 ratchet ownership (receiver side). When enabled this destination
    // generates and rotates X25519 ratchet keypairs, advertises the newest
    // public key in announces, and decrypts with the private ring. Disabled
    // by default — opt in via enableRatchets().
    this.ratchetsEnabled = false;
    /** @type {{privateKey: Uint8Array, publicKey: Uint8Array}[]|null} */
    this.ratchets = null;
    this.latestRatchetTime = 0;
    this.ratchetInterval = Destination.RATCHET_INTERVAL_MS;

    // RNS 1.6.0 — destination announce stamping. `_stampTargetValue` is the
    // operator-configured emission target (Destination.setStampValue); the
    // effective target floors at the transport's DESTINATION_VALUE. Stamps
    // are one-shot: generated once at the target, then reused verbatim on
    // every announce. When the owning Reticulum has a storage adapter, the
    // stamp is persisted through its persistor (Python keeps the same records
    // under `storage/stamps/*.dstamp`) and loaded on restart instead of
    // re-mined.
    /** @type {Uint8Array|null} */
    this._stamp = null;
    this._stampValue = null;
    /** @type {number|null} */
    this._stampTargetValue = null;
    /** In-flight generation promise (Python `stamp_generation_lock`).
     * @type {Promise<void>|null} */
    this._stampGeneration = null;
    /** @type {number|null} */
    this._linkCost = null;

    // §9.7 periodic re-announce scheduler state. `setInterval`-driven; the
    // loop survives individual announce failures so a transient crypto /
    // broadcast error doesn't permanently silence the destination.
    /** @type {ReturnType<typeof setInterval>|null} */
    this._announceTimer = null;
    this._announceIntervalMs = Destination.DEFAULT_ANNOUNCE_INTERVAL_MS;
    // Monotonic token bumped on every (re)start/stop so an announce whose
    // cadence was superseded while it was mid-flight (between a setInterval
    // tick and its eventual broadcast) can detect it is stale and abort before
    // going on air. Keeps restart/stop from emitting a straggler announce.
    this._announceGeneration = 0;

    // §Path responses: tag → { time, announceData, hasRatchet } cache so
    // retransmitted `path?` requests with a seen tag reuse the signed
    // announce payload instead of re-signing (and re-rotating ratchets) per
    // retransmission. Pruned to the {@link Destination.PR_TAG_WINDOW_SECS} on
    // every path response.
    /** @type {Map<string, {time: number, announceData: Uint8Array, hasRatchet: boolean}>} */
    this.pathResponses = new Map();
    /**
     * The whole-second timebase of the last announce this destination
     * emitted (`Destination.announce_timebase`): transit relays order path
     * table replacements by it, so a second announce in the same second
     * carries no new information. RNS 1.6.2 defers such an emission once
     * and drops it if it is still the same second after the wait.
     * @type {number}
     */
    this.announceTimebase = 0;
    /** @type {boolean} Whether a timebase-deferred announce is already waiting. */
    this._timebaseDeferredWaiting = false;
  }

  /**
   * @type {Uint8Array|null}
   */
  destinationHash;

  /**
   * @type {Uint8Array|null}
   */
  nameHash;

  /**
   * Seconds a path-response announce payload stays reusable for retransmitted
   * `path?` requests with the same tag.
   * @type {number}
   */
  static PR_TAG_WINDOW_SECS = 30;

  /**
   * Broadcasts an Announce packet advertising this destination's public key,
   * name hash and signed metadata so peers can learn and remember it.
   *
   * Emits with `context = NONE` (a regular periodic announce). Use
   * {@link announcePathResponse} to answer a `path?` request.
   *
   * @fires Destination#announced
   */
  async announce() {
    await this._emitAnnounce(ContextType.NONE);
  }

  /**
   * Broadcasts a **path-response** announce, identical body to a regular
   * announce (§4.1) but with the outer packet's context byte set to
   * `PATH_RESPONSE = 0x0B` (§7.2.4). Emitted in answer to an inbound `path?`
   * request so the requester can learn a route back to us. The announce body
   * validates identically under §4.5, and only the context byte distinguishes it.
   *
   * When called with the requesting PR's `tag`, the signed announce payload
   * is cached for {@link PR_TAG_WINDOW_SECS} seconds and retransmissions with the
   * same tag reuse it. The path-response cache keeps PR floods from forcing a
   * fresh signature (and ratchet rotation) per retransmitted request.
   *
   * @param {Uint8Array|null} [tag] The `path?` request tag that triggered
   *   this response, when known.
   * @fires Destination#announced
   */
  async announcePathResponse(tag = null) {
    await this._emitAnnounce(ContextType.PATH_RESPONSE, undefined, tag);
  }

  /**
   * Whether the periodic re-announce loop is currently running.
   * @returns {boolean}
   */
  isAnnouncing() {
    return this._announceTimer !== null;
  }

  /**
   * The active re-announce interval in milliseconds. This is the default
   * ({@link DEFAULT_ANNOUNCE_INTERVAL_MS}) until {@link startAnnouncing} is
   * called with an explicit `intervalMs`, after which it reflects the
   * (clamped) requested value.
   * @returns {number}
   */
  get announceIntervalMs() {
    return this._announceIntervalMs;
  }

  /**
   * Starts periodically re-announcing this destination so cached mesh paths
   * stay fresh (PROTOCOL-SPEC.md §7.5 and §9.7, "non-optional": without it,
   * transit relays evict the path within minutes and peers can no longer
   * reach you).
   *
   * The first announce fires immediately (so the destination becomes
   * reachable as soon as the loop starts), then repeats every `intervalMs`.
   * Each tick emits an announce (context NONE). A failed tick is logged and
   * does not stop the loop. An announce whose cadence is superseded while it
   * is mid-flight (restart/stop) is dropped before broadcasting, so updating
   * the cadence never emits a straggler.
   *
   * Calling this while the loop is already running updates the cadence: the
   * existing timer is cleared and a new one armed at the (possibly new)
   * interval, without emitting an extra immediate announce.
   *
   * `intervalMs` defaults to {@link DEFAULT_ANNOUNCE_INTERVAL_MS} and is
   * clamped to {@link MIN_ANNOUNCE_INTERVAL_MS} (sub-minute intervals trigger
   * ingress rate limiting and waste airtime, see §9.7).
   *
   * @param {Object} [options]
   * @param {number} [options.intervalMs] Cadence in ms (clamped to the floor).
   * @returns {void}
   * @fires Destination#announced
   */
  startAnnouncing(options = {}) {
    if (!this.identity) {
      throw new Error("Destination requires an identity to announce.");
    }
    if (!this.interfaceLayer) {
      throw new Error("Destination not bound to an RNS instance.");
    }

    const requested = options.intervalMs ?? this._announceIntervalMs;
    if (requested < Destination.MIN_ANNOUNCE_INTERVAL_MS) {
      log(
        "Destination",
        `Requested announce interval ${requested}ms is below the ${Destination.MIN_ANNOUNCE_INTERVAL_MS}ms floor (§9.7); clamping`,
        LogLevel.WARNING,
      );
    }
    this._announceIntervalMs = Math.max(
      requested,
      Destination.MIN_ANNOUNCE_INTERVAL_MS,
    );

    const wasRunning = this._announceTimer !== null;
    if (this._announceTimer) {
      clearInterval(this._announceTimer);
      this._announceTimer = null;
    }
    // Bump the generation first: any announce still in flight from the
    // previous cadence is now stale and will abort before broadcasting, and
    // the fresh-start immediate fire (and all future ticks) stamp themselves
    // with the new generation.
    this._announceGeneration++;
    // Emit the first announce only on a fresh start, so updating the cadence
    // via a second startAnnouncing() call doesn't burst extra announces.
    if (!wasRunning) {
      this._scheduledAnnounce();
    }
    this._announceTimer = setInterval(
      () => this._scheduledAnnounce(),
      this._announceIntervalMs,
    );
    log(
      "Destination",
      `Periodic re-announce every ${this._announceIntervalMs}ms`,
      LogLevel.NOTICE,
    );
  }

  /**
   * Stops the periodic re-announce loop started by {@link startAnnouncing}.
   * Safe to call when not running (no-op).
   */
  stopAnnouncing() {
    if (this._announceTimer) {
      clearInterval(this._announceTimer);
      this._announceTimer = null;
      // Invalidate any announce still in flight so a tick that fired just
      // before stop doesn't broadcast after we've supposedly halted.
      this._announceGeneration++;
      log("Destination", "Periodic re-announce stopped", LogLevel.NOTICE);
    }
  }

  /**
   * One periodic-announce tick. Errors are caught and logged so a transient
   * failure (for example no interface attached yet) does not tear down the loop.
   * @private
   */
  async _scheduledAnnounce() {
    // Stamp this tick with the generation active when it fired; if the cadence
    // is restarted or stopped while the announce is mid-flight, _emitAnnounce
    // sees a mismatch and drops it instead of emitting a straggler.
    const generation = this._announceGeneration;
    try {
      await this._emitAnnounce(ContextType.NONE, generation);
    } catch (/** @type {any} */ e) {
      log("Destination", `Scheduled announce failed: ${e}`, LogLevel.ERROR);
    }
  }

  /**
   * The stamp material this destination's announce stamp proves work against
   * (Python `Destination.stamp_material`):
   * `dest_hash ‖ public_key ‖ name_hash`.
   * @returns {Promise<Uint8Array>} 90 bytes.
   */
  async stampMaterial() {
    const destinationHash = this.destinationHash;
    const nameHash = this.nameHash;
    if (!destinationHash || !nameHash) {
      throw new Error("Destination hashes not computed.");
    }
    if (!this.identity) {
      throw new Error("Destination requires an identity to stamp.");
    }
    const publicKey = await this.identity.getPublicKey();
    const material = new Uint8Array(
      destinationHash.length + publicKey.length + nameHash.length,
    );
    material.set(destinationHash, 0);
    material.set(publicKey, destinationHash.length);
    material.set(nameHash, destinationHash.length + publicKey.length);
    return material;
  }

  /**
   * Extension-payload flag byte (Python `Destination.get_ext_flags`).
   * Reserved for future extension formats, and always 0x00 in 1.6.0.
   * @returns {number}
   */
  getExtFlags() {
    return 0x00;
  }

  /**
   * The effective announce stamp emission target (Python
   * `Destination.target_value`): the operator-configured target floored at
   * `Transport.DESTINATION_VALUE` and capped at `STAMP_COST_CAP`.
   * @returns {number}
   */
  get stampTargetValue() {
    return Math.min(
      STAMP_COST_CAP,
      Math.max(
        this._stampTargetValue ?? TransportCore.DESTINATION_VALUE,
        TransportCore.DESTINATION_VALUE,
      ),
    );
  }

  /**
   * Sets the target stamp value for this destination's announces (Python
   * `Destination.set_value`). Clamped to `[Transport.DESTINATION_VALUE,
   * STAMP_COST_CAP]`.
   * @param {number} value
   */
  setStampValue(value) {
    this._stampTargetValue = Math.min(
      STAMP_COST_CAP,
      Math.max(Number(value), TransportCore.DESTINATION_VALUE),
    );
  }

  /**
   * Sets the required link request stamp cost signaled in announces (Python
   * `Destination.set_link_cost`). Zero disables link request stamping for
   * this destination. Clamped to `[0, Transport.LINK_COST_CAP]`.
   * @param {number} cost
   */
  setLinkCost(cost) {
    this._linkCost = Math.max(
      0,
      Math.min(Number(cost), TransportCore.LINK_COST_CAP),
    );
  }

  /**
   * The announced link request stamp cost (Python `Destination.get_link_cost`):
   * the destination-specific cost, or the transport default `LR_COST` when
   * none was set. Clamped to `[0, STAMP_COST_CAP]`.
   * @returns {number}
   */
  getLinkCost() {
    const cost = this._linkCost ?? TransportCore.LR_COST;
    return Math.max(0, Math.min(cost, STAMP_COST_CAP));
  }

  /**
   * Ensures this destination holds an announce stamp meeting the effective
   * target (Python `Destination._await_stamp`). One-shot: the stamp is
   * generated once and reused verbatim on every announce. Generation is
   * skipped entirely while `Transport.STAMP_DESTINATIONS` is off.
   *
   * Restart tolerance mirrors the Python reference: before mining, the
   * owning Reticulum's persistor is consulted for a persisted stamp
   * (`Stamps.load_destination_stamp`). A freshly mined stamp is stored back
   * (`store_destination_stamp`). Without a storage adapter, or on a bare
   * test layer without a persistor, the stamp stays memory-only.
   *
   * Mining dispatches through the installed stamp engine
   * (`generateStamp(material, cost, { expandRounds: 0, size })`, where Python
   * passes `expand_rounds=0, size=Identity.STAMPLENGTH`), so the proof-of-work
   * search runs off the calling thread, and only the fractional value lookup
   * (`Stamps.stamp_value` parity) executes here. The `expandRounds: 0` is
   * load-bearing: omitting it would mine against a 3000-round workblock no
   * validator accepts.
   *
   * Concurrent callers share one generation (Python `stamp_generation_lock`):
   * the periodic re-announce loop racing a direct announce must not
   * double-mine a multi-minute proof-of-work.
   *
   * @returns {Promise<boolean>} Whether a usable stamp is held.
   */
  async ensureStamp() {
    const destinationHash = this.destinationHash;
    if (!TransportCore.STAMP_DESTINATIONS) return false;
    if (!destinationHash) return false;
    if (
      this._stamp != null &&
      this._stampValue != null &&
      this._stampValue >= quantizeCost(this.stampTargetValue)
    ) {
      return true;
    }
    if (!this._stampGeneration) {
      this._stampGeneration = this._generateStamp().finally(() => {
        this._stampGeneration = null;
      });
    }
    await this._stampGeneration;
    return this._stamp != null;
  }

  /**
   * Loads, or mines and persists, the announce stamp (Python
   * `Destination._await_stamp`'s locked body). Runs under the
   * {@link Destination#ensureStamp} generation gate so only one search is
   * ever in flight.
   * @returns {Promise<void>}
   * @private
   */
  async _generateStamp() {
    const destinationHash = this.destinationHash;
    if (!destinationHash) return;
    const material = await this.stampMaterial();
    const target = this.stampTargetValue;
    const persistor = this._stampPersistor();
    if (persistor) {
      const persisted = await persistor.loadDestinationStamp(
        destinationHash,
        material,
        target,
      );
      if (persisted) {
        [this._stamp, this._stampValue] = persisted;
        log(
          "Destination",
          `Loaded persisted announce stamp with value ${this._stampValue} for ${toHex(destinationHash)}`,
          LogLevel.DEBUG,
        );
        return;
      }
    }
    const generated = await generateStamp(material, target, {
      expandRounds: 0,
      size: STAMP_LENGTH,
    });
    if (!generated) return;
    const [stamp] = generated;
    this._stamp = stamp;
    this._stampValue = await stampValue(material, stamp);
    log(
      "Destination",
      `Generated announce stamp with value ${this._stampValue} for ${toHex(destinationHash)}`,
      LogLevel.DEBUG,
    );
    // Store before the announce goes on air (Python `store_destination_stamp`
    // in `_await_stamp`), so a crash right after emission cannot lose the
    // just-mined proof-of-work.
    if (persistor) {
      await persistor.storeDestinationStamp(
        destinationHash,
        stamp,
        this._stampValue,
      );
    }
  }

  /**
   * The owning Reticulum's persistor, when one is wired (real stacks pass
   * the `Reticulum` instance as `interfaceLayer`). Null on bare test layers.
   * Stamps then run memory-only, as before persistence landed.
   * @returns {import("../storage/persistor.js").Persistor|null}
   * @private
   */
  _stampPersistor() {
    const persistor =
      /** @type {any} */ (this.interfaceLayer)?.persistor ?? null;
    return typeof persistor?.loadDestinationStamp === "function"
      ? persistor
      : null;
  }

  /**
   * Builds the RNS 1.6.0 announce extension payload when stamping is on:
   * `[0xC1 marker][flags][14-byte stamp][cost mantissa][cost anchor]`.
   * @returns {Promise<Uint8Array|null>} 18 bytes, or null when
   *   `STAMP_DESTINATIONS` is off (or stamp generation failed).
   * @private
   */
  async _extPayloadForAnnounce() {
    if (!TransportCore.STAMP_DESTINATIONS) return null;
    const destinationHash = this.destinationHash;
    if (!destinationHash) return null;
    if (!(await this.ensureStamp())) {
      log(
        "Destination",
        `Could not generate destination stamp for ${toHex(destinationHash)}, announce emission cancelled`,
        LogLevel.WARNING,
      );
      return null;
    }
    const stamp = this._stamp;
    if (!stamp) return null;
    const costBytes = costToBytes(this.getLinkCost());
    const ext = new Uint8Array(EXT_PAYLOAD_LENGTH);
    ext[0] = EXT_PAYLOAD_MARKER;
    ext[1] = this.getExtFlags();
    ext.set(stamp, EXT_HEADER_LENGTH);
    // Wire order mirrors Python: [mantissa, integer(anchor)] — the anchor
    // byte sits last and doubles as the future-format flag carrier.
    ext[EXT_PAYLOAD_LENGTH - 2] = costBytes[1];
    ext[EXT_PAYLOAD_LENGTH - 1] = costBytes[0];
    return ext;
  }

  /**
   * Builds and broadcasts an announce packet with the given context byte.
   * Shared by {@link announce} (NONE) and {@link announcePathResponse}
   * (PATH_RESPONSE).
   *
   * The periodic loop passes the generation token active when its tick fired.
   * If the cadence has since been restarted or stopped, the in-flight announce
   * aborts right before broadcasting so restart/stop never emit a straggler.
   * Direct ({@link announce} / {@link announcePathResponse}) callers omit it
   * and always emit.
   *
   * A tagged PATH_RESPONSE consults the {@link pathResponses} cache first and
   * reuses the cached payload when the tag was answered within
   * {@link Destination.PR_TAG_WINDOW_SECS} seconds, the defense against PR floods
   * forcing a fresh signature (and ratchet rotation) per retransmission.
   * Generation from scratch otherwise, and a
   * fresh tagged response is cached.
   *
   * @param {number} contextByte
   * @param {number} [generation] Generation token (periodic path only).
   * @param {Uint8Array|null} [tag] The `path?` request tag for PATH_RESPONSE.
   * @private
   */
  async _emitAnnounce(contextByte, generation, tag = null) {
    if (!this.interfaceLayer)
      throw new Error("Destination not bound to an RNS instance.");

    if (!this.identity) {
      throw new Error("Destination requires an identity to announce.");
    }

    if (!this.destinationHash || !this.nameHash) {
      throw new Error("Destination hashes not computed.");
    }

    // RNS 1.6.2 (Python `Destination._announce`): a non-path-response
    // announce whose whole-second timebase is not newer than the last one
    // this destination emitted is deferred once by 2.5 s and dropped if it
    // is still the same second after the wait. Transit relays order path
    // table replacements by the timebase, so a same-second announce is
    // useless airtime — and two emissions in one second would make the
    // later one indistinguishable from a replay to the replacement logic.
    if (
      contextByte !== ContextType.PATH_RESPONSE &&
      TransportCore.THROTTLE_TIMEBASE_ANNOUNCES
    ) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (nowSec <= this.announceTimebase) {
        if (this._timebaseDeferredWaiting) {
          log(
            "Destination",
            `Timebase-equivalent announce emission with already deferred announce attempted, dropping`,
            LogLevel.WARNING,
          );
          return;
        }
        log(
          "Destination",
          `Timebase-equivalent announce emission attempted, deferring`,
          LogLevel.DEBUG,
        );
        this._timebaseDeferredWaiting = true;
        setTimeout(() => {
          this._timebaseDeferredWaiting = false;
          this._emitAnnounce(contextByte, generation, tag).catch((err) =>
            log(
              "Destination",
              `Error while processing timebase-deferred announce: ${err}`,
              LogLevel.ERROR,
            ),
          );
        }, 2500);
        return;
      }
    }

    const tagKey =
      contextByte === ContextType.PATH_RESPONSE && tag ? toHex(tag) : null;

    /** @type {Uint8Array|null} */
    let payload = null;
    let hasRatchet = false;

    if (tagKey) {
      this._prunePathResponses();
      const cached = this.pathResponses.get(tagKey);
      if (cached) {
        payload = cached.announceData;
        // The ratchet context_flag matches the payload we are retransmitting.
        hasRatchet = cached.hasRatchet;
        log(
          "Destination",
          "Using cached announce data for answering path request",
          LogLevel.DEBUG,
        );
      }
    }

    if (!payload) {
      if (this.nameHash.length !== 10) {
        throw new Error("nameHash must be 10 bytes");
      }

      // 1. Announce random_hash (SPEC.md §4.1):
      //    5 random bytes || big-endian uint40 Unix-seconds.
      //    Transit relays decode bytes [5:10] as the emission timestamp for
      //    path-table replacement ordering (§4.5 step 6.3). 10 fully-random
      //    bytes would be the microReticulum bug (§9.10).
      const announceTimebase = Math.floor(Date.now() / 1000);
      const randomHash = createAnnounceRandomHash(
        Identity.getRandomHash(),
        announceTimebase,
      );
      this.announceTimebase = announceTimebase;

      // 2. Fetch the 64-byte Public Key (32 bytes X25519 + 32 bytes Ed25519)
      const pubKey = await this.identity.getPublicKey();

      // 3. Prepare App Data (The human-readable name or metadata). RNS 1.6.0:
      //    when destination stamping is on, the 18-byte stamp extension
      //    payload is appended to app_data *before* signing, exactly like
      //    Python's `Destination._announce`.
      /** @type {Uint8Array|null} */
      let appData = this.appData ?? this.identity.appData;
      const extPayload = await this._extPayloadForAnnounce();
      if (extPayload) {
        appData = concatBytes(appData ?? new Uint8Array(0), extPayload);
      }

      // §7.4 ratchet: when forward-secrecy ratchets are enabled on this
      // destination, rotate if due and embed the current ratchet public (32 B)
      // into both the signed data and the announce body, and set the packet
      // context_flag so receivers parse it (§4.5). Empty when disabled —
      // the wire's empty-ratchet slot.
      const ratchetBytes = await this._currentRatchetForAnnounce();
      hasRatchet = ratchetBytes.length > 0;

      // 4. Construct the Data to be Signed
      // [DestHash (16)] + [PubKey (64)] + [NameHash (10)] + [RandomHash (10)] + [Ratchet (0|32)] + [AppData]
      const signedData = new Uint8Array(
        16 + 64 + 10 + 10 + ratchetBytes.length + appData.length,
      );
      signedData.set(this.destinationHash, 0);
      signedData.set(pubKey, 16);
      signedData.set(this.nameHash, 16 + 64);
      signedData.set(randomHash, 16 + 64 + 10);
      signedData.set(ratchetBytes, 16 + 64 + 10 + 10);
      signedData.set(appData, 16 + 64 + 10 + 10 + ratchetBytes.length);

      // 5. Generate the 64-byte Ed25519 Signature
      const signature = await this.identity.sign(signedData);

      // 6. Construct the final Announce Payload for the wire
      // [PubKey (64)] + [NameHash (10)] + [RandomHash (10)] + [Ratchet (0|32)] + [Signature (64)] + [AppData]
      payload = new Uint8Array(
        64 + 10 + 10 + ratchetBytes.length + 64 + appData.length,
      );
      payload.set(pubKey, 0);
      payload.set(this.nameHash, 64);
      payload.set(randomHash, 64 + 10);
      payload.set(ratchetBytes, 64 + 10 + 10);
      payload.set(signature, 64 + 10 + 10 + ratchetBytes.length);
      payload.set(appData, 64 + 10 + 10 + ratchetBytes.length + 64);

      if (tagKey) {
        this.pathResponses.set(tagKey, {
          time: Date.now() / 1000,
          announceData: payload,
          hasRatchet,
        });
      }
    }

    // Wire-format invariant: a ratchet-less, app_data-less announce body is
    // pub(64) + name_hash(10) + random_hash(10) + signature(64) = 148 bytes.
    if (payload.length < 148) {
      throw new Error(
        `Announce payload too small (${payload.length} bytes); check the body construction`,
      );
    }

    const announcePacket = new Packet({
      packetType: PacketType.ANNOUNCE,
      destinationType: this.type,
      destinationHash: this.destinationHash,
      transportType: TransportType.BROADCAST,
      contextFlag: hasRatchet,
      contextByte,
      payload: /** @type {Uint8Array} */ (payload),
    });

    // If this fire was scheduled by the periodic loop and its cadence has
    // since been restarted or stopped, drop the straggler before it goes on
    // air — the new loop (if any) emits on its own schedule.
    if (generation !== undefined && generation !== this._announceGeneration) {
      log(
        "Destination",
        "Dropping stale in-flight announce (cadence restarted/stopped)",
        LogLevel.DEBUG,
      );
      return;
    }
    this.interfaceLayer.broadcast(announcePacket);
    // Transport fact for observers (work document #34 narration): the
    // announce went on air. Emitted for both periodic and manual announces
    this.dispatchEvent(
      new CustomEvent("announced", {
        detail: { destinationHash: this.destinationHash, contextByte },
      }),
    );
  }

  /**
   * Drops {@link pathResponses} entries older than
   * {@link Destination.PR_TAG_WINDOW_SECS} seconds (a stale-entry sweep).
   * @private
   */
  _prunePathResponses() {
    const now = Date.now() / 1000;
    for (const [key, entry] of this.pathResponses) {
      if (now > entry.time + Destination.PR_TAG_WINDOW_SECS) {
        this.pathResponses.delete(key);
      }
    }
  }

  /**
   * Enables forward-secrecy ratchets on this destination (§7.4).
   *
   * The owned ratchet private-key ring is persisted (signed by this
   * destination's identity) so a restart can still decrypt messages encrypted
   * to prior ratchets. On the first run (no persisted ring) an initial key is
   * generated immediately. Otherwise the persisted ring is loaded and a fresh
   * key is rotated on the next announce. Inbound packets are decrypted
   * against the private ring before the long-term key.
   *
   * @returns {Promise<void>}
   */
  async enableRatchets() {
    if (this.ratchetsEnabled) return;
    if (!this.identity) {
      throw new Error("Ratchets require an identity.");
    }
    this.ratchets = [];
    this.ratchetsEnabled = true;
    // Hydrate the persisted private ring (if any) so messages encrypted to
    // pre-restart ratchets still decrypt. latestRatchetTime stays 0 so the
    // next announce rotates a fresh key (matching RNS.Destination), while the
    // retained ring keeps decrypting in-flight traffic (§7.4).
    const restored = await this._loadOwnedRatchets();
    if (!restored || this.ratchets.length === 0) {
      // First run (or empty/missing store): seed the initial key now so
      // callers can read ratchets[0] before the first announce.
      await this.rotateRatchets(true);
    }
  }

  /**
   * Rotates the ratchet ring when the interval has elapsed
   * (Destination.RATCHET_INTERVAL), inserting the newest key at index 0 and
   * capping the ring to {@link Destination.MAX_RATCHETS}. Pass `force` to
   * generate a key unconditionally (used for the initial key). The rotated
   * ring is persisted (signed by the identity) so a restart retains the
   * private keys.
   *
   * No-op when ratchets are not enabled.
   *
   * @param {boolean} [force=false]
   * @returns {Promise<void>}
   */
  async rotateRatchets(force = false) {
    if (!this.ratchetsEnabled || !this.ratchets) return;
    const now = Date.now();
    if (!force && now <= this.latestRatchetTime + this.ratchetInterval) {
      return;
    }
    const kp = await generateX25519KeyPair();
    this.ratchets.unshift({
      privateKey: await exportRawPrivateKey(kp.privateKey),
      publicKey: await exportPublicKey(kp.publicKey),
    });
    while (this.ratchets.length > Destination.MAX_RATCHETS) {
      this.ratchets.pop();
    }
    this.latestRatchetTime = now;
    await this._persistOwnedRatchets();
  }

  /**
   * The current (newest) ratchet public key for inclusion in announces, or an
   * empty array when ratchets are disabled. Rotates first if due.
   *
   * @returns {Promise<Uint8Array>}
   * @private
   */
  async _currentRatchetForAnnounce() {
    if (!this.ratchetsEnabled || !this.ratchets || this.ratchets.length === 0) {
      return new Uint8Array(0);
    }
    await this.rotateRatchets();
    return this.ratchets[0].publicKey.slice();
  }

  /**
   * The backing storage adapter when one is bound (via the Reticulum interface
   * layer), else null. Ratchets then run memory-only (no restart tolerance).
   *
   * @returns {import("../storage/storage.js").StorageAdapter|null}
   * @private
   */
  _ratchetStorage() {
    return this.interfaceLayer?.storage ?? null;
  }

  /**
   * Encodes the owned ratchet ring into the persisted (signed) blob, mirroring
   * `RNS.Destination._persist_ratchets`: the signature is computed over the
   * msgpack-packed ring, then both are wrapped in a second msgpack map.
   *
   * Layout: `msgpack({ signature: Ed25519_sign(packedRing), ratchets: packedRing })`
   * where `packedRing = msgpack([[priv32, pub32], ...])`.
   *
   * @returns {Promise<Uint8Array>}
   * @private
   */
  async _encodeOwnedRatchets() {
    const identity = this.identity;
    const ratchets = this.ratchets;
    if (!identity) {
      throw new Error("Cannot encode ratchets without an identity.");
    }
    if (!ratchets) {
      throw new Error("Cannot encode ratchets: no ring initialized.");
    }
    const packedRing = MicroMsgPack.encode(
      ratchets.map((r) => [r.privateKey, r.publicKey]),
    );
    const signature = await identity.sign(packedRing);
    return MicroMsgPack.encode({ signature, ratchets: packedRing });
  }

  /**
   * Loads and validates the persisted owned ratchet ring for this destination.
   * On success hydrates `this.ratchets` (newest first) and returns true. On any
   * failure (absent, corrupt, or bad signature) it leaves `this.ratchets` untouched
   * and returns false.
   *
   * @returns {Promise<boolean>}
   * @private
   */
  async _loadOwnedRatchets() {
    const adapter = this._ratchetStorage();
    const identity = this.identity;
    if (!adapter || !this.destinationHash || !identity) return false;
    let bytes;
    try {
      bytes = await adapter.loadOwnedRatchets(toHex(this.destinationHash));
    } catch (e) {
      log("Destination", `Failed to load ratchets: ${e}`, LogLevel.WARNING);
      return false;
    }
    if (!bytes) return false;
    try {
      const data = MicroMsgPack.decode(bytes);
      if (
        !data ||
        !(data.signature instanceof Uint8Array) ||
        !(data.ratchets instanceof Uint8Array)
      ) {
        return false;
      }
      if (!(await identity.validate(data.signature, data.ratchets))) {
        log(
          "Destination",
          "Persisted ratchet ring signature invalid; ignoring.",
          LogLevel.WARNING,
        );
        return false;
      }
      const ring = MicroMsgPack.decode(data.ratchets);
      if (!Array.isArray(ring)) return false;
      const parsed = [];
      for (const entry of ring) {
        if (!Array.isArray(entry) || entry.length !== 2) return false;
        const [priv, pub] = entry;
        if (!(priv instanceof Uint8Array) || priv.length !== 32) return false;
        if (!(pub instanceof Uint8Array) || pub.length !== 32) return false;
        parsed.push({
          privateKey: new Uint8Array(priv),
          publicKey: new Uint8Array(pub),
        });
      }
      this.ratchets = parsed;
      return true;
    } catch (e) {
      log(
        "Destination",
        `Persisted ratchet ring corrupt: ${e}`,
        LogLevel.WARNING,
      );
      return false;
    }
  }

  /**
   * Persists the current owned ratchet ring (signed). Failures are logged and
   * swallowed: the in-memory ring still works, only restart-tolerance is lost.
   *
   * @returns {Promise<void>}
   * @private
   */
  async _persistOwnedRatchets() {
    const adapter = this._ratchetStorage();
    if (!adapter || !this.destinationHash || !this.ratchets) return;
    try {
      const blob = await this._encodeOwnedRatchets();
      await adapter.saveOwnedRatchets(toHex(this.destinationHash), blob);
    } catch (e) {
      log("Destination", `Failed to persist ratchets: ${e}`, LogLevel.WARNING);
    }
  }

  /**
   * Static factory for creating a destination.
   * @param {string} name
   * @param {Direction} direction
   * @param {DestType} type
   * @param {Identity|null} identity
   * @param {import("../core/reticulum.js").Reticulum|null} interfaceLayer - An object that manages destinations and dispatches link requests.
   * @returns {Promise<Destination>}
   */
  static async create(
    name,
    direction,
    type,
    identity = null,
    interfaceLayer = null,
  ) {
    const dest = new Destination(
      name,
      direction,
      type,
      identity,
      interfaceLayer,
    );
    await dest._computeHashes();
    return dest;
  }

  /**
   * Computes the nameHash and destinationHash.
   * @private
   */
  async _computeHashes() {
    const encoder = new TextEncoder();
    const nameBytes = encoder.encode(this.name);

    // nameHash = SHA256(full_app_name_string)[:10]
    const nameHashBuffer = await crypto.subtle.digest(
      "SHA-256",
      /** @type {any} */ (nameBytes),
    );
    this.nameHash = new Uint8Array(nameHashBuffer.slice(0, 10));

    if (this.type === DestType.SINGLE && this.identity) {
      // destHash = SHA256(nameHash || identityHash)[:16]
      const combined = new Uint8Array(
        this.nameHash.length + this.identity.identityHash.length,
      );
      combined.set(this.nameHash, 0);
      combined.set(this.identity.identityHash, this.nameHash.length);

      const destHashBuffer = await crypto.subtle.digest(
        "SHA-256",
        /** @type {any} */ (combined),
      );
      this.destinationHash = new Uint8Array(destHashBuffer.slice(0, 16));
    } else if (this.type === DestType.GROUP && this.identity) {
      // Same as SINGLE for GROUP
      const combined = new Uint8Array(
        this.nameHash.length + this.identity.identityHash.length,
      );
      combined.set(this.nameHash, 0);
      combined.set(this.identity.identityHash, this.nameHash.length);

      const destHashBuffer = await crypto.subtle.digest(
        "SHA-256",
        /** @type {any} */ (combined),
      );
      this.destinationHash = new Uint8Array(destHashBuffer.slice(0, 16));
    } else if (this.type === DestType.PLAIN) {
      // destHash = SHA256(nameHash)[:16]
      const destHashBuffer = await crypto.subtle.digest(
        "SHA-256",
        /** @type {any} */ (this.nameHash),
      );
      this.destinationHash = new Uint8Array(destHashBuffer.slice(0, 16));
    } else {
      this.destinationHash = null;
    }
  }

  /**
   * Creates an IN destination.
   * @param {string} name
   * @param {DestType} type
   * @param {Identity|null} identity
   * @param {import("../core/reticulum.js").Reticulum|null} interfaceLayer - An object that manages destinations and dispatches link requests.
   * @returns {Promise<Destination>}
   */
  static async IN(name, type, identity = null, interfaceLayer = null) {
    return await Destination.create(
      name,
      Direction.IN,
      type,
      identity,
      interfaceLayer,
    );
  }

  /**
   * Creates an OUT destination.
   * @param {string} name
   * @param {DestType} type
   * @param {Identity|null} identity
   * @param {import("../core/reticulum.js").Reticulum|null} interfaceLayer - An object that manages destinations and dispatches link requests.
   * @returns {Promise<Destination>}
   */
  static async OUT(name, type, identity = null, interfaceLayer = null) {
    return await Destination.create(
      name,
      Direction.OUT,
      type,
      identity,
      interfaceLayer,
    );
  }

  /**
   * Creates an OUT destination from a known destination hash (work document
   * #34). It dials a peer whose destination hash the application learned
   * through its own channels (for example an `rns://` URL) instead of from a stored
   * {@link Identity}.
   *
   * The peer's public key is required to verify the LRPROOF during link
   * establishment (it is not carried on the wire, so a link request alone
   * cannot authenticate the responder), so the identity is hydrated from the
   * transport's known-destinations cache. When unknown, a path request is
   * sent and the peer's announce awaited. Its announce carries the public
   * key that proves the peer's identity during the link proof phase.
   *
   * @param {string} name
   * @param {Uint8Array} destinationHash 16-byte destination hash.
   * @param {import("../core/reticulum.js").Reticulum|null} interfaceLayer - An object that manages destinations and dispatches link requests.
   * @param {number} [timeoutMs=30000] How long to await the peer's announce
   *   when the identity is not cached.
   * @returns {Promise<Destination>}
   * @throws {TypeError} when `destinationHash` is not a 16-byte Uint8Array.
   * @throws {Error} when no `interfaceLayer` is bound.
   * @throws {import("../transport/transport.js").UnknownIdentityError} when
   *   the peer's identity is unknown and cannot be solicited in time.
   * @throws {Error} when the recalled identity does not hash to
   *   `destinationHash` under `name` (wrong app name for that hash?).
   */
  static async recalled(
    name,
    destinationHash,
    interfaceLayer = null,
    timeoutMs = 30_000,
  ) {
    if (
      !(destinationHash instanceof Uint8Array) ||
      destinationHash.length !== Identity.TRUNCATED_HASH_LENGTH
    ) {
      throw new TypeError(
        `destinationHash must be a ${Identity.TRUNCATED_HASH_LENGTH}-byte Uint8Array`,
      );
    }
    if (!interfaceLayer) {
      throw new Error("Destination not bound to an RNS instance.");
    }
    const identity = await interfaceLayer.transport.recallOrSolicitIdentity(
      destinationHash,
      timeoutMs,
    );
    const dest = await Destination.OUT(
      name,
      DestType.SINGLE,
      identity,
      interfaceLayer,
    );
    if (
      !bytesEqual(
        /** @type {Uint8Array} */ (dest.destinationHash),
        destinationHash,
      )
    ) {
      throw new Error(
        `recalled identity for ${toHex(destinationHash)} does not hash to it ` +
          `under name "${name}" — wrong name for that destination?`,
      );
    }
    return dest;
  }

  /**
   * Creates a SINGLE destination.
   * @param {string} name
   * @param {Direction} direction
   * @param {Identity|null} identity
   * @returns {Promise<Destination>}
   */
  static async SINGLE(name, direction, identity = null) {
    return await Destination.create(name, direction, DestType.SINGLE, identity);
  }

  /**
   * Creates a GROUP destination.
   * @param {string} name
   * @param {Direction} direction
   * @param {Identity|null} identity
   * @returns {Promise<Destination>}
   */
  static async GROUP(name, direction, identity = null) {
    return await Destination.create(name, direction, DestType.GROUP, identity);
  }

  /**
   * Creates a PLAIN destination.
   * @param {string} name
   * @param {Direction} direction
   * @returns {Promise<Destination>}
   */
  static async PLAIN(name, direction) {
    return await Destination.create(name, direction, DestType.PLAIN, null);
  }

  /**
   * Gets the salt for key derivation: the destination hash itself.
   * @returns {Uint8Array}
   */
  getSalt() {
    return this.destinationHash ?? new Uint8Array(16);
  }

  /**
   * Initiates an encrypted link to this remote (OUT) destination.
   *
   * Delegates to `Link.initiate`, which generates the ephemeral keypair, builds
   * and sends the LINKREQUEST, registers the link with the transport, and
   * transitions to HANDSHAKE. This method then awaits `Link.whenActive()` so
   * that the returned link is fully established (LRPROOF validated, session
   * keys derived) and ready to carry application DATA. For example, it is safe to call
   * `link.identify(...)` immediately on the resolved value.
   *
   * @returns {Promise<import('../transport/link.js').Link>}
   */
  async createLink() {
    if (this.direction !== Direction.OUT) {
      throw new Error("Can only initiate links to OUT destinations.");
    }
    if (!this.interfaceLayer) {
      throw new Error("Destination not bound to an RNS instance.");
    }
    const link = await Link.initiate(this, this.interfaceLayer.transport);
    return await link.whenActive();
  }

  /**
   * Handles incoming packets routed to this destination.
   * @param {import('./packet.js').Packet} packet
   * @param {import("../interfaces/base.js").Interface} receivingInterface
   */
  async receive(packet, receivingInterface) {
    log(
      "Destination",
      `Destination ${this.name} received packet type ${packet.packetType}`,
      LogLevel.DEBUG,
    );

    // Dispatch to internal handlers based on packet type
    switch (packet.packetType) {
      case PacketType.DATA:
        await this._handleData(packet);
        break;
      case PacketType.LINKREQUEST:
        this.dispatchEvent(
          new CustomEvent("link_request", {
            detail: { packet, receivingInterface },
          }),
        );
        break;
      // Add other types as needed
    }
  }

  /**
   * Accepts an incoming LINKREQUEST and returns the established {@link Link},
   * or `null` when the request was malformed (bad payload size, unusable
   * ephemeral keys), mirroring the Python reference's validate_request.
   * @param {import('./packet.js').Packet} packet
   * @param {import('../interfaces/base.js').Interface | null} [receivingInterface]
   * @returns {Promise<import("../transport/link.js").Link|null>}
   */
  async acceptLink(packet, receivingInterface = null) {
    return await this.respondToLinkRequest(packet, receivingInterface);
  }

  /**
   * Registers a server-side REQUEST handler for a path string
   * (PROTOCOL-SPEC.md §11.3, §11.4).
   *
   * The path is hashed to `SHA-256(path)[:16]` and stored keyed by that hash.
   * the path string itself never appears on the wire. When a REQUEST arrives
   * on a Link whose responder destination is this one, `Link._handleRequest`
   * looks the handler up by the path hash, enforces the `allow` mode, and
   * invokes `responseGenerator` to produce the response value.
   *
   * @param {string} path - Opaque path token (for example `"/page/index.mu"`).
   * @param {object} options
   * @param {RequestGenerator} options.responseGenerator - Produces the response value.
   * @param {Allow} [options.allow=Allow.ALL] - Authorization mode.
   * @param {Uint8Array[]} [options.allowedList=[]] - Identity hashes permitted under `Allow.LIST`.
   * @param {boolean} [options.autoCompress=false] - Hint for the (future) Resource response path.
   * @returns {Promise<Uint8Array>} the 16-byte path hash the handler is keyed under.
   */
  async registerRequestHandler(path, options) {
    if (typeof options?.responseGenerator !== "function") {
      throw new TypeError("responseGenerator must be a function");
    }
    const encoder = new TextEncoder();
    const pathHash = await Identity.truncatedHash(encoder.encode(path));
    this.requestHandlers.set(toHex(pathHash), {
      path,
      responseGenerator: options.responseGenerator,
      allow: options.allow ?? Allow.ALL,
      allowedList: options.allowedList ?? [],
      autoCompress: options.autoCompress ?? false,
    });
    return pathHash;
  }

  /**
   * Removes a previously registered REQUEST handler.
   * @param {string} path
   * @returns {Promise<boolean>} true if a handler was removed.
   */
  async removeRequestHandler(path) {
    const encoder = new TextEncoder();
    const pathHash = await Identity.truncatedHash(encoder.encode(path));
    return this.requestHandlers.delete(toHex(pathHash));
  }

  /**
   * Decrypts (where applicable) and dispatches an inbound DATA packet
   * as a `data` event.
   *
   * For a CTX_NONE DATA packet addressed to a SINGLE destination we hold the
   * private key for, this also emits the regular PROOF receipt (§6.5) so the
   * sender's `PacketReceipt` resolves. Without it, the sender retransmits
   * indefinitely (and, on a link, the KEEPALIVE budget is exhausted).
   * @param {import('./packet.js').Packet} packet
   * @private
   */
  async _handleData(packet) {
    let plaintext = null;
    if (this.type === DestType.SINGLE && this.identity) {
      const identity = this.identity;
      // §7.4: try each owned ratchet private key (newest first) before the
      // long-term key, so messages encrypted to a just-rotated ratchet still
      // decrypt. Identity.decrypt performs the long-term fallback itself.
      const privRing =
        this.ratchetsEnabled && this.ratchets
          ? this.ratchets.map((r) => r.privateKey)
          : null;
      plaintext = await identity.decrypt(packet.payload, privRing);
      // §7.4: if ratchet decryption failed, another process sharing this
      // storage may have rotated and persisted a newer ring. Reload and retry
      // once (mirrors the RNS.Destination decrypt path).
      if (!plaintext && privRing && (await this._loadOwnedRatchets())) {
        const reloaded = this.ratchets;
        if (reloaded) {
          plaintext = await identity.decrypt(
            packet.payload,
            reloaded.map((r) => r.privateKey),
          );
        }
      }
    } else {
      plaintext = packet.payload;
    }

    if (plaintext) {
      this.dispatchEvent(new CustomEvent("data", { detail: { plaintext } }));

      // §6.5: emit a regular PROOF for opportunistic CTX_NONE DATA once the
      // packet has been successfully received and processed.
      if (
        packet.packetType === PacketType.DATA &&
        packet.contextByte === ContextType.NONE &&
        this.type === DestType.SINGLE &&
        this.identity &&
        this.identity.ed25519Priv &&
        this.interfaceLayer
      ) {
        try {
          await this._provePacket(packet);
        } catch (err) {
          log("Destination", `Failed to emit PROOF: ${err}`, LogLevel.WARNING);
        }
      }
    }
  }

  /**
   * Builds and sends the regular PROOF for a received DATA packet (§6.5).
   *
   *   packet_hash = SHA-256(get_hashable_part(packet))   (32 bytes)
   *   signature   = Ed25519_sign(packet_hash)            (64 bytes)
   *   proof_data  = implicit (signature) | explicit (packet_hash || signature)
   *
   * The PROOF is a `packet_type = PROOF (3)`, `context = NONE (0x00)` packet
   * addressed to `dest_hash = packet_hash[:16]` (the synthetic ProofDestination).
   * Upstream defaults to the 64-byte implicit form (`use_implicit_proof = True`).
   *
   * @param {import('./packet.js').Packet} packet
   * @private
   */
  async _provePacket(packet) {
    // _handleData guards these before calling, but narrow for the type checker
    // and defensive callers alike.
    if (!this.identity || !this.interfaceLayer) return;
    const packetHash = await packet.getHash();
    const signature = await this.identity.sign(packetHash);

    const useImplicit =
      /** @type {{ useImplicitProof?: boolean } | null} */ (this.interfaceLayer)
        ?.useImplicitProof ?? true;

    let proofData;
    if (useImplicit) {
      proofData = signature;
    } else {
      proofData = new Uint8Array(96);
      proofData.set(packetHash, 0);
      proofData.set(signature, 32);
    }

    const proofPacket = new Packet({
      packetType: PacketType.PROOF,
      destinationType: DestType.SINGLE,
      destinationHash: packetHash.slice(0, 16),
      contextByte: ContextType.NONE,
      payload: proofData,
    });

    this.interfaceLayer.broadcast(proofPacket);
  }

  /**
   * Responds to an incoming LINKREQUEST by accepting the link.
   *
   * Delegates to `Link.accept`, which derives the link_id, generates the
   * responder ephemeral key, derives the session keys, builds and sends the
   * LRPROOF, and registers the link with the transport.
   *
   * @param {import('../core/packet.js').Packet} requestPacket
   * @param {import('../interfaces/base.js').Interface | null} [receivingInterface] -
   *   Interface the LINKREQUEST arrived on, captured as the link's return
   *   path (`Link.attachedInterface`). Callers must pass what they got from
   *   the `link_request` event (its `detail.receivingInterface` field).
   * @returns {Promise<import('../transport/link.js').Link|null>} The
   *   half-established link, or `null` when the request was malformed.
   */
  async respondToLinkRequest(requestPacket, receivingInterface = null) {
    if (!this.interfaceLayer || !this.interfaceLayer.transport) {
      throw new Error(
        "Destination not bound to an RNS instance with a transport.",
      );
    }
    const link = await Link.accept(
      this,
      this.interfaceLayer.transport,
      requestPacket,
      receivingInterface,
    );
    if (!link) return null;
    log(
      "Destination",
      `[LINK] Handshake response sent to link_id: ${toHex(link.linkId)}`,
      LogLevel.DEBUG,
    );
    return link;
  }

  /**
   * Caches a learned identity into an explicit map (work doc #37). Called by
   * `TransportCore.rememberIdentity` with its instance-scoped cache.
   *
   * @param {Map<string, KnownDestination>} knownDestinations
   * @param {Uint8Array} packetHash
   * @param {Uint8Array} destinationHash
   * @param {Uint8Array} publicKey
   * @param {Uint8Array|null} appData
   * @param {Uint8Array|null} [stamp] RNS 1.6.0 announce stamp, when valid.
   * @param {number|null} [stampValue] The stamp's fractional value.
   * @param {number|null} [linkCost] The announced link request stamp cost.
   */
  static async rememberInto(
    knownDestinations,
    packetHash,
    destinationHash,
    publicKey,
    appData = null,
    stamp = null,
    stampValue = null,
    linkCost = null,
  ) {
    const key = toHex(destinationHash);
    const existing = knownDestinations.get(key);
    if (existing) {
      log("Destination", `Updating destination ${key}`, LogLevel.DEBUG);
      if (!bytesEqual(existing.packetHash, packetHash)) {
        log(
          "Destination",
          `  - packetHash changed to ${toHex(packetHash)}`,
          LogLevel.DEBUG,
        );
      }
      if (!bytesEqual(existing.publicKey, publicKey)) {
        log(
          "Destination",
          `  - publicKey changed to ${toHex(publicKey)}`,
          LogLevel.DEBUG,
        );
      }
      if (!appDataEquals(existing.appData, appData)) {
        log("Destination", `  - appData changed`, LogLevel.DEBUG);
      }
      knownDestinations.set(key, {
        timestamp: Date.now() / 1000,
        packetHash,
        publicKey,
        appData,
        stamp,
        stampValue,
        linkCost,
      });
    } else {
      log("Destination", `Saving new destination ${key}`, LogLevel.DEBUG);
      knownDestinations.set(key, {
        timestamp: Date.now() / 1000,
        packetHash,
        publicKey,
        appData,
        stamp,
        stampValue,
        linkCost,
      });
    }
  }

  /**
   * Recalls a learned identity from an explicit map (work doc #37). Called by
   * `TransportCore.recallIdentity` with its instance-scoped cache.
   *
   * @param {Map<string, KnownDestination>} knownDestinations
   * @param {Uint8Array} targetHash
   * @param {boolean} fromIdentityHash
   * @returns {Promise<Identity|null>}
   */
  static async recallFrom(
    knownDestinations,
    targetHash,
    fromIdentityHash = false,
  ) {
    if (fromIdentityHash) {
      for (const entry of knownDestinations.values()) {
        const identity = await Identity.fromPublicKey(entry.publicKey);

        if (bytesEqual(targetHash, identity.identityHash)) {
          identity.appData = entry.appData
            ? new Uint8Array(entry.appData)
            : new Uint8Array();
          return identity;
        }
      }
      return null;
    } else {
      const entry = knownDestinations.get(toHex(targetHash));
      if (entry) {
        const identity = await Identity.fromPublicKey(entry.publicKey);
        identity.appData = entry.appData
          ? new Uint8Array(entry.appData)
          : new Uint8Array();
        return identity;
      }
      return null;
    }
  }

  /**
   * Caches an announced ratchet public key into an explicit map (work doc
   * #37). Called by `TransportCore.rememberRatchet` with its instance-scoped
   * cache.
   *
   * @param {Map<string, {ratchet: Uint8Array, received: number}>} knownRatchets
   * @param {Uint8Array} destinationHash
   * @param {Uint8Array} ratchet - 32-byte ratchet X25519 public key.
   */
  static rememberRatchetInto(knownRatchets, destinationHash, ratchet) {
    if (!ratchet || ratchet.length === 0) return;
    const key = toHex(destinationHash);
    const copy = new Uint8Array(ratchet);
    const existing = knownRatchets.get(key);
    if (existing && bytesEqual(existing.ratchet, copy)) return;
    knownRatchets.set(key, {
      ratchet: copy,
      received: Date.now(),
    });
  }

  /**
   * Recalls the newest non-expired ratchet public key from an explicit map
   * (work doc #37). Called by `TransportCore.recallRatchet` with its
   * instance-scoped cache.
   *
   * @param {Map<string, {ratchet: Uint8Array, received: number}>} knownRatchets
   * @param {Uint8Array} destinationHash
   * @returns {Uint8Array|null}
   */
  static recallRatchetFrom(knownRatchets, destinationHash) {
    if (!knownRatchets) return null;
    const key = toHex(destinationHash);
    const entry = knownRatchets.get(key);
    if (!entry) return null;
    if (Date.now() > entry.received + Destination.RATCHET_EXPIRY_MS) {
      knownRatchets.delete(key);
      return null;
    }
    return entry.ratchet;
  }

  /**
   * Drops expired and obsolete peer ratchets from a known-ratchets map. Called
   * once at startup after persistence hydration (mirrors
   * `RNS.Identity._clean_ratchets`): an entry is removed when it is past
   * {@link Destination.RATCHET_EXPIRY_MS} or its destination is no longer in
   * `knownDestinations` (the peer was forgotten).
   *
   * @param {Map<string, {ratchet: Uint8Array, received: number}>} knownRatchets
   *   The ratchet map to clean (a transport's instance cache).
   * @param {Map<string, KnownDestination>} knownDestinations The
   *   corresponding identity map.
   * @returns {number} the number of entries removed.
   */
  static cleanKnownRatchets(knownRatchets, knownDestinations) {
    let removed = 0;
    const now = Date.now();
    for (const [key, entry] of knownRatchets) {
      const expired = now > entry.received + Destination.RATCHET_EXPIRY_MS;
      const unknown = !knownDestinations.has(key);
      if (expired || unknown) {
        knownRatchets.delete(key);
        removed++;
      }
    }
    return removed;
  }

  /**
   * Encrypts data for this destination's identity.
   * @param {Uint8Array} data
   * @return {Promise<Uint8Array>}
   */
  async encrypt(data) {
    if (!this.identity) {
      throw new Error("Destination requires an identity to encrypt.");
    }
    // §7.4: encrypt to the recipient's newest known ratchet public key for
    // forward secrecy when one was learned from an announce; otherwise fall
    // back to the long-term X25519 key (Identity.encrypt handles ratchet=null).
    const caches = this._cacheMaps();
    const ratchet =
      caches && this.destinationHash
        ? Destination.recallRatchetFrom(
            caches.knownRatchets,
            this.destinationHash,
          )
        : null;
    return await this.identity.encrypt(data, ratchet);
  }

  /**
   * The cache maps this destination reads (ratchets) from: the transport's
   * instance-scoped caches of the attached interface layer (work doc #37).
   * Standalone destinations (no layer) have no learned ratchets, so `encrypt`
   * falls back to the long-term key, matching a destination that never heard
   * an announce.
   * @returns {{knownRatchets: Map<string, {ratchet: Uint8Array, received: number}>}|null}
   * @private
   */
  _cacheMaps() {
    const iface = /** @type {any} */ (this.interfaceLayer);
    return iface?.transport?.caches ?? null;
  }

  /**
   * Decrypts data that was encrypted for this destination's identity.
   *
   * Tries each owned ratchet private key (newest first) before the long-term
   * key (§7.4), so messages encrypted to a just-rotated ratchet still decrypt.
   * Returns `null` when decryption fails (wrong recipient / unknown key).
   *
   * @param {Uint8Array} data
   * @returns {Promise<Uint8Array|null>}
   */
  async decrypt(data) {
    if (!this.identity) {
      throw new Error("Destination requires an identity to decrypt.");
    }
    const privRing =
      this.ratchetsEnabled && this.ratchets
        ? this.ratchets.map((r) => r.privateKey)
        : null;
    return await this.identity.decrypt(data, privRing);
  }

  /**
   * Encrypts the packet payload for this destination and sends it via the
   * bound transport.
   * @param {Packet} packet
   * @returns {Promise<import("./packet_receipt.js").PacketReceipt|null>}
   *   The proof receipt tracked by the transport for an opportunistic
   *   CTX_NONE DATA packet (observable via `whenSettled()`), or `null` for
   *   any other packet shape.
   */
  async send(packet) {
    if (!this.interfaceLayer) {
      throw new Error("Destination not bound to an RNS instance.");
    }
    const encryptedPayload = await this.encrypt(packet.payload);
    const encryptedPacket = new Packet({
      headerType: packet.headerType,
      hops: packet.hops,
      transportType: packet.transportType,
      destinationType: packet.destinationType,
      destinationHash: packet.destinationHash,
      packetType: packet.packetType,
      contextFlag: packet.contextFlag,
      contextByte: packet.contextByte,
      payload: encryptedPayload,
      transportId: packet.transportId,
    });

    return await this.interfaceLayer.transport.sendPacket(encryptedPacket);
  }
}
