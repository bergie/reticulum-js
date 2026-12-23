/**
 * @file resource.js
 * @description Resource fragmentation protocol (PROTOCOL-SPEC.md §10).
 *
 * Implements:
 *
 *   - sender preparation: random prefix, link-encrypt-whole-then-slice,
 *     hashmap construction with COLLISION_GUARD_SIZE collision avoidance.
 *   - RESOURCE_ADV advertisement with correct flags/context.
 *   - receiver accept with advertised-size cap (§10.4 bomb defense).
 *   - the receiver request loop (RESOURCE_REQ) with windowed pacing and
 *     RESOURCE_HMU hashmap continuation for resources with more parts than
 *     HASHMAP_MAX_LEN.
 *   - part matching by 4-byte map_hash (out-of-order tolerant).
 *   - assembly: link-decrypt, strip prefix, optional decompress, hash check.
 *   - RESOURCE_PRF proof handshake (receiver proves, sender validates).
 *   - RESOURCE_ICL / RESOURCE_RCL cancellation.
 *   - §10.3 multi-segment splitting: payloads over MAX_EFFICIENT_SIZE are
 *     sent as sequentially-advertised segments tied by the first segment's
 *     hash (`o`), and reassembled receiver-side by
 *     {@link SplitResourceAssembler}.
 *   - §10.4 `x` flag: response metadata traveling inside the hashed/
 *     compressed/encrypted blob (see {@link Resource.metadata}).
 *
 * Not yet implemented: sliding-window rate adaptation, watchdog /
 * advertisement retransmit, and the full decompression-bomb streaming bound
 * (a receive-time `d` cap is enforced now).
 */

import { bytesEqual, concatBytes, toHex } from "../utils/encoding.js";
import { LogLevel, log } from "../utils/log.js";
import { MicroMsgPack } from "../utils/msgpack.js";
import { Identity } from "./identity.js";
import { ContextType, DestType, Packet, PacketType } from "./packet.js";
import {
  ResourceAdvertisement,
  ResourceFlag,
} from "./resource_advertisement.js";

/**
 * Status of a {@link Resource} transfer, mirroring `RNS.ResourceStatus`
 * (NONE → QUEUED → ADVERTISED → TRANSFERRING → COMPLETE, plus the failure
 * states FAILED/CORRUPT/REJECTED).
 * @enum {number}
 */
export const ResourceStatus = {
  NONE: 0,
  QUEUED: 1,
  ADVERTISED: 2,
  TRANSFERRING: 3,
  ASSEMBLING: 4,
  AWAITING_PROOF: 5,
  COMPLETE: 6,
  FAILED: 7,
  CORRUPT: 8,
  REJECTED: 9,
};

/** Receiver-side RESOURCE_REQ hashmap-exhausted flag values (§10.5). */
const HASHMAP_IS_NOT_EXHAUSTED = 0x00;
const HASHMAP_IS_EXHAUSTED = 0xff;
/**
 * RESOURCE_REQ flag: the advertisement carried no hashmap at all, so request
 * the initial hashmap window (RNS 1.6.0 `Resource.HASHMAP_IS_EMPTY`. A
 * sender may strip the advertisement hashmap when it exceeds the link MDU).
 */
const HASHMAP_IS_EMPTY = 0xfe;

/**
 * Minimal bzip2 compressor/decompressor duck-type for Resource compression.
 * @typedef {object} Bzip2
 * @property {(data: Uint8Array) => Uint8Array} compress
 * @property {(data: Uint8Array, outputLen: number) => Uint8Array} decompress
 */

/**
 * A Reticulum Resource: a fragmented transfer riding on top of an ACTIVE Link.
 *
 * Construct with `data` for the sender side (then `await resource.advertise()`),
 * or via {@link Resource.accept} on the receiver side. Both sides emit
 * `progress` / `complete` / `failed` events, and expose `whenComplete()` for
 * promise-based consumers.
 */
export class Resource extends EventTarget {
  /**
   * Size of the throwaway random prefix prepended to the wire body (§10.2
   * step 3). Distinct from the advertisement `r` field.
   */
  static RANDOM_HASH_SIZE = 4;

  /** `RNS.Reticulum.IFAC_MIN_SIZE` (reserved IFAC bytes when computing SDU). */
  static IFAC_MIN_SIZE = 1;

  /**
   * `RNS.Packet.HEADER_MAXSIZE`: worst-case header after relay HEADER_1→HEADER_2
   * conversion: flags(1) + hops(1) + transport_id(16) + dest_hash(16) + context(1).
   */
  static HEADER_MAX_SIZE = 35;

  /** Initial receiver request window (§10.10). */
  static WINDOW = 4;
  /** Floor the request window shrinks to under losses (§10.10). */
  static WINDOW_MIN = 2;
  /** Request-window ceiling on slow links (§10.10). */
  static WINDOW_MAX_SLOW = 10;
  /** Request-window ceiling on very slow links (§10.10). */
  static WINDOW_MAX_VERY_SLOW = 4;
  /** Request-window ceiling on fast links (§10.10). */
  static WINDOW_MAX_FAST = 75;
  /** How far the window may drift above the floor before the floor creeps. */
  static WINDOW_FLEXIBILITY = 4;
  /** Consecutive fast windows before the ceiling escalates to fast. */
  static FAST_RATE_THRESHOLD = Resource.WINDOW_MAX_SLOW - Resource.WINDOW - 2;
  /** Consecutive very-slow windows before the ceiling drops to very slow. */
  static VERY_SLOW_RATE_THRESHOLD = 2;
  /** Window rate (bytes/s) considered fast enough for the large window. */
  static RATE_FAST = (50 * 1000) / 8;
  /** Window rate (bytes/s) considered very slow. */
  static RATE_VERY_SLOW = (2 * 1000) / 8;

  /** Collision-guard span uses the slow-link window cap (§10.10). */
  static HASHMAP_FIXED_OVERHEAD = 134;

  /** Cap on advertised transfer/logical size at accept time (§10.4 bomb defense). */
  static DEFAULT_MAX_SIZE = 32 * 1024 * 1024;

  /**
   * Absolute cap on the advertised part count `n` at accept time. Defends
   * against a single RESOURCE_ADV that advertises a tiny `t` but a huge `n`:
   * the receiver allocates `new Array(n).fill(null)` for the parts, so an
   * unbounded `n` is a one-packet OOM. Set generously enough that any
   * legitimate transfer up to {@link DEFAULT_MAX_SIZE} at the minimum MTU
   * (219 → sdu 183 → ~183k parts for 32 MiB) still fits, with headroom.
   */
  static DEFAULT_MAX_PARTS = 262144;

  /** Max encodable metadata size: 3-byte length prefix limits it to 16 MiB-1. */
  static METADATA_MAX_SIZE = 0xffffff;

  /**
   * Logical bytes per Resource segment (§10.3). Larger payloads are split
   * into `l` sequentially-advertised segments tied together by the first
   * segment's hash (`o`). Segment 1 counts the metadata prefix toward its
   * budget, so its payload share is smaller by the prefix length.
   */
  static MAX_EFFICIENT_SIZE = 1 * 1024 * 1024 - 1;

  /** Sanity ceiling on an advertised total segment count `l`. */
  static DEFAULT_MAX_SEGMENTS = 4096;

  /**
   * Ceiling on the reassembled logical size of a split Resource. The
   * per-segment `t` and `d` caps bound each transfer, and this bounds their sum.
   */
  static DEFAULT_MAX_TOTAL_SIZE = 256 * 1024 * 1024;

  /** Receiver request window during a transfer. */
  window = Resource.WINDOW;

  /** Ceiling the request window grows toward (fast links earn the large one). */
  windowMax = Resource.WINDOW_MAX_SLOW;

  /** Floor the request window shrinks to under losses. */
  windowMin = Resource.WINDOW_MIN;

  /** How far the window may drift above the floor before the floor creeps. */
  windowFlexibility = Resource.WINDOW_FLEXIBILITY;

  /** Consecutive fast windows observed (escalates the ceiling). */
  fastRateRounds = 0;

  /** Consecutive very-slow windows observed (drops the ceiling). */
  verySlowRateRounds = 0;

  /** Epoch ms the current window's RESOURCE_REQ went out. */
  reqSentAt = 0;

  /** Part bytes received within the current window. */
  reqWindowRxd = 0;

  /**
   * Watchdog constants mirroring the Python reference's `Resource`
   * (`MAX_RETRIES`, `PART_TIMEOUT_FACTOR`, `PER_RETRY_DELAY`,
   * `SENDER_GRACE_TIME`, `PROCESSING_GRACE`, `RETRY_GRACE_TIME`,
   * `PROOF_TIMEOUT_FACTOR`). The JS watchdog ticks from the link's 1 Hz
   * watchdog instead of a per-resource thread. The semantics (bounded
   * stalls, bounded retries, then a failing cancel that drops the transfer
   * buffers) are the same.
   */
  static MAX_RETRIES = 16;
  /** Multiplier on the expected part-transfer time before a receiver retry. */
  static PART_TIMEOUT_FACTOR = 4;
  /** Extra per-retry wait (seconds), applied cumulatively (receiver). */
  static PER_RETRY_DELAY = 0.5;
  /** Sender grace over the whole request window (seconds). */
  static SENDER_GRACE_TIME = 10.0;
  /** Grace over the advertisement timeout (seconds). */
  static PROCESSING_GRACE = 1.0;
  /** Grace over the part-stall timeout (seconds). */
  static RETRY_GRACE_TIME = 0.25;
  /** Multiplier on RTT when waiting for the final proof (vs a full req/resp). */
  static PROOF_TIMEOUT_FACTOR = 3;

  /**
   * @param {Object} options
   * @param {Uint8Array|undefined} [options.data] - Sender-side payload.
   * @param {any} [options.metadata] - Sender-side response metadata (§10.4
   *   `x` flag). Encoded as msgpack and prepended to the payload as
   *   `3-byte BE size ‖ packed metadata` before hashing/compression, matching
   *   the reference implementation's file-with-metadata transfers. Receivers
   *   expose the decoded value as {@link Resource.metadata} and strip it from
   *   {@link Resource.data}.
   * @param {import("../transport/link.js").Link|undefined} [options.link]
   * @param {boolean} [options.autoCompress=true]
   * @param {Uint8Array} [options.originalHash]
   * @param {Uint8Array} [options.requestId] - Associated REQUEST id (§11).
   * @param {boolean} [options.isRequest=false] - This Resource is a REQUEST body.
   * @param {boolean} [options.isResponse=false] - This Resource is a RESPONSE body.
   * @param {boolean} [options.appFlag=false] - RNS 1.6.0 application signaling
   *   carried in the advertisement flags byte (bit 6).
   * @param {Bzip2} [options.bz2] - Injected bz2 module, never imported by the library.
   */
  constructor(options = {}) {
    super();
    this.data = options.data;
    /**
     * Response metadata: the decoded value on the receiver (after assembly),
     * or the caller-supplied value on the sender.
     * @type {any}
     */
    this.metadata = undefined;
    this.hasMetadata = false;
    /**
     * Sender-side `3-byte BE size ‖ msgpack(metadata)` prefix (§10.4). The
     * prefix is part of the hashed/compressed/encrypted blob on the wire.
     * @type {Uint8Array|undefined}
     */
    this.metadataPrefix = undefined;
    if (options.metadata !== undefined && options.metadata !== null) {
      const packed = MicroMsgPack.encode(options.metadata);
      if (packed.length > Resource.METADATA_MAX_SIZE) {
        throw new Error("Resource metadata size exceeded");
      }
      const prefix = new Uint8Array(3);
      prefix[0] = packed.length >> 16;
      prefix[1] = (packed.length >> 8) & 0xff;
      prefix[2] = packed.length & 0xff;
      this.metadataPrefix = concatBytes(prefix, packed);
      this.hasMetadata = true;
      this.metadata = options.metadata;
    }
    /** @type {import("../transport/link.js").Link} */
    this.link = /** @type {import("../transport/link.js").Link} */ (
      options.link
    );
    this.autoCompress = options.autoCompress ?? true;
    this.originalHash = options.originalHash;
    this.requestId = options.requestId;
    this.isRequest = options.isRequest ?? false;
    this.isResponse = options.isResponse ?? false;
    // RNS 1.6.0: application signalling carried in advertisement flags bit 6
    // (Python `Resource(app_flag=…)`, relayed across segments).
    this.appFlag = options.appFlag ?? false;
    /** @type {Bzip2|undefined} */
    this.bz2 = options.bz2;

    this.status = ResourceStatus.NONE;
    /** @type {(Uint8Array|null)[]} */
    this.parts = [];
    /** @type {Uint8Array[]} */ // expected 4-byte map_hashes per part
    this.hashmap = [];
    this.receivedCount = 0;
    this.totalParts = 0;
    this.totalSize = 0; // t: encrypted wire byte length
    this.size = 0;
    /** @type {Uint8Array|undefined} */ // h: SHA-256(plaintext ‖ r)
    this.hash = undefined;
    /** @type {Uint8Array|undefined} */ // r: 4-byte integrity/hashmap salt
    this.randomHash = undefined;
    /** @type {Uint8Array|undefined} */ // SHA-256(plaintext ‖ hash); receiver returns this
    this.expectedProof = undefined;
    this.compressed = false;
    this.encrypted = false;
    this.split = false;
    this.segmentIndex = 1;
    this.totalSegments = 1;
    this.uncompressedSize = 0;
    /** Outstanding part requests in the current window (receiver). */
    this.outstanding = 0;
    /** RNS 1.6.0: an EXHAUSTED/EMPTY request awaits an HMU before further
     * requests go out (Python `Resource.waiting_for_hmu`). */
    this.waitingForHmu = false;
    /** Whether sender preparation is done. */
    this._prepared = false;

    // ── Watchdog state (Python Resource.__watchdog_job parity) ──
    /** Retries left before the watchdog cancels a stalled transfer. */
    this.retriesLeft = Resource.MAX_RETRIES;
    /** Epoch ms of the last transfer activity in either direction. */
    this.lastActivity = Date.now();
    /** Epoch ms the current segment's advertisement was (re)sent (sender). */
    this.advSentAt = 0;
    /** Whether any part request has arrived (sender). Distinguishes advertisement from transfer stalls. */
    this._gotPartRequests = false;
  }

  /**
   * Maximum part body size. Parts are raw slices of the already-encrypted
   * whole, sent as `context=RESOURCE` packets which are NOT token-encrypted
   * (§10.6 gotcha), so the full SDU is available for part data.
   * @returns {number}
   */
  get sdu() {
    if (!this.link) return 0;
    return this.link.mtu - Resource.HEADER_MAX_SIZE - Resource.IFAC_MIN_SIZE;
  }

  /**
   * Number of 4-byte map_hashes that fit in one advertisement's `m` field
   * (§10.4): `floor((link.mdu - 134) / 4)`. At the default MDU 431 this is 74.
   * @returns {number}
   */
  get hashmapMaxLen() {
    if (!this.link) return 0;
    return Math.floor((this.link.mdu - Resource.HASHMAP_FIXED_OVERHEAD) / 4);
  }

  /**
   * Collision-guard span (§10.2 step 7): map_hashes must be unique within this
   * many parts of any position.
   * @returns {number}
   */
  get collisionGuardSize() {
    return 2 * Resource.WINDOW_MAX_SLOW + this.hashmapMaxLen;
  }

  // -----------------------------------------------------------------------
  // Sender side
  // -----------------------------------------------------------------------

  /**
   * Prepares the resource for sending (§10.2): optional compression, integrity
   * material over the uncompressed plaintext, link-encrypt the whole
   * `prefix ‖ body` blob, slice into SDU parts, and build the collision-guarded
   * hashmap. Idempotent.
   * @returns {Promise<void>}
   * @private
   */
  async _prepareSender() {
    if (this._prepared) return;
    if (!(this.data instanceof Uint8Array)) {
      throw new TypeError("Resource sender data must be a Uint8Array");
    }
    // §10.4 `x` flag: the metadata prefix is part of the hashed/compressed/
    // encrypted blob on the wire — integrity material, compression and the
    // proof all cover `prefix ‖ payload` as one plaintext.
    const plaintext = this.metadataPrefix
      ? concatBytes(this.metadataPrefix, this.data)
      : this.data;

    if (plaintext.length > Resource.MAX_EFFICIENT_SIZE) {
      // §10.3: split into segments. Only the first segment is prepared now;
      // subsequent segments are prepared (and advertised) one by one as each
      // predecessor's proof arrives, so at most one segment is in flight.
      this.split = true;
      this.segmentIndex = 1;
      this.totalSegments =
        Math.floor((plaintext.length - 1) / Resource.MAX_EFFICIENT_SIZE) + 1;
      this._fullPlaintext = plaintext;
      // Segment preparation reads `_fullPlaintext`; the original `data`
      // reference (the caller's payload) is redundant from here on — drop it
      // so a split transfer holds one copy of the payload, not two.
      this.data = undefined;
      await this._prepareSegment();
      this._prepared = true;
      return;
    }

    this.uncompressedSize = plaintext.length; // d: original uncompressed size

    // §10.2 step 2 — optional bz2 compression (only if a module was injected).
    // A compressor failure falls back to uncompressed transfer rather than
    // aborting the resource — the Python reference wraps bz2.compress in a
    // try/except and sends uncompressed (RNS 1.5.1, c1d7c12b).
    let body = plaintext;
    if (this.autoCompress && this.bz2) {
      try {
        const compressed = this.bz2.compress(plaintext);
        if (compressed.length < plaintext.length) {
          body = compressed;
          this.compressed = true;
        }
      } catch (err) {
        log(
          "Resource",
          `Could not auto-compress resource data, falling back to uncompressed transfer: ${/** @type {any} */ (err).message ?? err}`,
          LogLevel.DEBUG,
        );
      }
    }

    await this._buildIntegrityAndParts(plaintext, body);
    // Non-split transfer fully prepared: the encrypted part slices are the
    // wire form and the only thing the sender ever needs again (re-serves on
    // RESOURCE_REQ, waits for the proof). The plaintext payload reference is
    // redundant — drop it, halving the transfer's retained footprint. Large
    // (split) transfers drop `data` earlier, right after `_fullPlaintext` is
    // captured.
    this.data = undefined;
    this._prepared = true;
  }

  /**
   * Prepares the segment at {@link Resource.segmentIndex} of a split
   * resource: slices the full plaintext, re-evaluates per-segment compression,
   * and rebuilds integrity material, parts and hashmap.
   *
   * @returns {Promise<void>}
   * @private
   */
  async _prepareSegment() {
    const full = /** @type {Uint8Array} */ (this._fullPlaintext);
    const start = (this.segmentIndex - 1) * Resource.MAX_EFFICIENT_SIZE;
    const plaintext = full.subarray(
      start,
      Math.min(start + Resource.MAX_EFFICIENT_SIZE, full.length),
    );
    this.uncompressedSize = plaintext.length; // d: per-segment logical size
    this._sentPartIndices = new Set(); // per-segment sender progress

    let body = plaintext;
    this.compressed = false;
    if (this.autoCompress && this.bz2) {
      // Same compress-failure fallback as _prepareSender (RNS 1.5.1, c1d7c12b).
      try {
        const compressed = this.bz2.compress(plaintext);
        if (compressed.length < plaintext.length) {
          body = compressed;
          this.compressed = true;
        }
      } catch (err) {
        log(
          "Resource",
          `Could not auto-compress segment ${this.segmentIndex}, falling back to uncompressed transfer: ${/** @type {any} */ (err).message ?? err}`,
          LogLevel.DEBUG,
        );
      }
    }

    await this._buildIntegrityAndParts(plaintext, body);
    // `o` ties all segments to the first segment's hash.
    if (this.segmentIndex === 1) this.originalHash = this.hash;
  }

  /**
   * Computes the integrity material (hash, expected_proof, random_hash salt),
   * link-encrypts `prefix ‖ body`, slices into parts, and builds the hashmap.
   *
   * Integrity is always over the uncompressed `plaintext` (§10.2 step 5), even
   * when `body` is the compressed form, because the receiver decompresses before the
   * hash check.
   *
   * @param {Uint8Array} plaintext
   * @param {Uint8Array} body
   * @returns {Promise<void>}
   * @private
   */
  async _buildIntegrityAndParts(plaintext, body) {
    // Retry with a fresh salt if the collision guard trips (§10.2 step 7).
    for (let attempt = 0; attempt < 8; attempt++) {
      // r: 4-byte integrity/hashmap salt (advertisement `r` field).
      this.randomHash = Identity.getRandomHash().slice(
        0,
        Resource.RANDOM_HASH_SIZE,
      );

      // h = SHA-256(plaintext ‖ r); expected_proof = SHA-256(plaintext ‖ h).
      this.hash = await Identity.fullHash(
        concatBytes(plaintext, this.randomHash),
      );
      this.expectedProof = await Identity.fullHash(
        concatBytes(plaintext, this.hash),
      );

      // Encrypt the WHOLE `prefix ‖ body` once (§10.12), then slice.
      const prefix = Identity.getRandomHash().slice(
        0,
        Resource.RANDOM_HASH_SIZE,
      );
      if (!this.link.token) {
        throw new Error("Link token unavailable; handshake not complete.");
      }
      const encrypted = await this.link.token.encrypt(
        concatBytes(prefix, body),
      );
      this.encrypted = true;
      this.totalSize = encrypted.length; // t
      this.totalParts = Math.max(1, Math.ceil(encrypted.length / this.sdu));

      this.parts = [];
      for (let i = 0; i < this.totalParts; i++) {
        const start = i * this.sdu;
        this.parts.push(
          encrypted.subarray(
            start,
            Math.min(start + this.sdu, encrypted.length),
          ),
        );
      }

      // Build hashmap; bail & regenerate the salt if a collision is found.
      this.hashmap = await Promise.all(
        this.parts.map((p) => this._mapHash(/** @type {Uint8Array} */ (p))),
      );
      if (!this._hasCollision()) {
        return;
      }
      log(
        "Resource",
        `Hashmap collision on attempt ${attempt + 1}; regenerating salt`,
        LogLevel.DEBUG,
      );
    }
    throw new Error("Failed to construct a collision-free resource hashmap");
  }

  /**
   * 4-byte map_hash for a part: `SHA-256(part ‖ r)[:4]` (§10.6).
   * @param {Uint8Array} part
   * @returns {Promise<Uint8Array>}
   * @private
   */
  async _mapHash(part) {
    const full = await Identity.fullHash(
      concatBytes(part, /** @type {Uint8Array} */ (this.randomHash)),
    );
    return full.slice(0, 4);
  }

  /**
   * Returns true if any two map_hashes collide within COLLISION_GUARD_SIZE of
   * each other (§10.2 step 7).
   * @returns {boolean}
   * @private
   */
  _hasCollision() {
    const span = this.collisionGuardSize;
    for (let i = 0; i < this.hashmap.length; i++) {
      const lo = Math.max(0, i - span);
      for (let j = lo; j < i; j++) {
        if (bytesEqual(this.hashmap[i], this.hashmap[j])) return true;
      }
    }
    return false;
  }

  /**
   * The hashmap fragment carried in this advertisement's `m` field: the first
   * `hashmapMaxLen` 4-byte map_hashes concatenated (§10.4).
   * @returns {Uint8Array}
   * @private
   */
  _advHashmapFragment() {
    const count = Math.min(this.hashmap.length, this.hashmapMaxLen);
    return concatBytes(...this.hashmap.slice(0, count));
  }

  /**
   * Builds and sends the RESOURCE_ADV (§10.4). The link registers this
   * resource as an outgoing transfer keyed by `hash`.
   * @returns {Promise<void>}
   */
  async advertise() {
    if (!this.link) throw new Error("Resource.advertise requires a link");
    await this._prepareSender();
    if (this.status !== ResourceStatus.NONE) {
      throw new Error("Resource already advertised or in progress");
    }

    this.status = ResourceStatus.QUEUED;
    await this._advertiseSegment();
    this.status = ResourceStatus.ADVERTISED;
  }

  /**
   * Advertises the segment currently prepared on this resource. Split
   * resources call this once per segment as their predecessors' proofs
   * arrive. Single-segment resources call it once from
   * {@link Resource.advertise}.
   *
   * @returns {Promise<void>}
   * @private
   */
  async _advertiseSegment() {
    let f = 0;
    if (this.encrypted) f |= ResourceFlag.ENCRYPTED;
    if (this.compressed) f |= ResourceFlag.COMPRESSED;
    if (this.split) f |= ResourceFlag.SPLIT;
    if (this.isRequest) f |= ResourceFlag.IS_REQUEST;
    if (this.isResponse) f |= ResourceFlag.IS_RESPONSE;
    if (this.hasMetadata) f |= ResourceFlag.HAS_METADATA;
    if (this.appFlag) f |= ResourceFlag.APP_FLAG;

    const adv = new ResourceAdvertisement({
      t: this.totalSize,
      d: this.uncompressedSize,
      n: this.totalParts,
      h: /** @type {Uint8Array} */ (this.hash),
      r: /** @type {Uint8Array} */ (this.randomHash),
      o: this.originalHash || this.hash,
      i: this.segmentIndex,
      l: this.totalSegments,
      q: this.requestId,
      f,
      m: this._advHashmapFragment(),
    });

    // RNS 1.6.0: when the packed advertisement exceeds the link's negotiated
    // MDU, the initial hashmap is dropped and the receiver requests it via a
    // HASHMAP_IS_EMPTY req (Python `ResourceAdvertisement.pack`).
    let packed = adv.pack();
    if (packed.length > this.link.mdu) {
      log(
        "Resource",
        `Resource advertisement (${packed.length}B) exceeds link MDU, deferring initial HMU`,
        LogLevel.DEBUG,
      );
      adv.m = new Uint8Array(0);
      packed = adv.pack();
    }

    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.link.linkId,
      contextByte: ContextType.RESOURCE_ADV,
      payload: packed,
    });

    this.link._registerOutgoingResource(this);
    await this.link.send(packet);
    this.advSentAt = Date.now();
    this.lastActivity = this.advSentAt;
    // A (re)sent advertisement opens a fresh "waiting for the first part
    // request" window — the sender watchdog's advertisement-retry branch.
    this._gotPartRequests = false;
    log(
      "Resource",
      `Advertised ${this.totalParts} parts (${this.totalSize}B)` +
        (this.split
          ? ` segment ${this.segmentIndex}/${this.totalSegments}`
          : "") +
        ` h=${toHex(/** @type {Uint8Array} */ (this.hash).subarray(0, 8))}…`,
      LogLevel.DEBUG,
    );
  }

  /**
   * Sender: fulfils an inbound RESOURCE_REQ (§10.5 and §10.7). It emits the
   * requested RESOURCE part packets, and a RESOURCE_HMU continuation when the
   * receiver signaled hashmap exhaustion.
   * @param {Uint8Array} body
   * @returns {Promise<void>}
   */
  async handleRequest(body) {
    const { requested, exhausted, hashmapIsEmpty, lastMapHash } =
      this._parseRequest(body);
    // Watchdog bookkeeping: a part request is sender-side transfer activity.
    this._gotPartRequests = true;
    this.lastActivity = Date.now();
    // §10.7: fulfil parts for EVERY req, including exhausted ones.
    for (const mh of requested) {
      const idx = this._findPartByMapHash(mh);
      if (idx < 0) {
        log(
          "Resource",
          "Requested map_hash not found; skipping",
          LogLevel.DEBUG,
        );
        continue;
      }
      await this._sendPart(/** @type {Uint8Array} */ (this.parts[idx]));
      this._sentPartIndices ??= new Set();
      this._sentPartIndices.add(idx);
      // Sender-side progress: unique parts delivered so far. Re-requests for
      // a lost part do not advance the count.
      this.dispatchEvent(
        new CustomEvent("progress", {
          detail: {
            sent: this._sentPartIndices.size,
            total: this.totalParts,
            progress: this.totalParts
              ? this._sentPartIndices.size / this.totalParts
              : 0,
          },
        }),
      );
    }
    if (hashmapIsEmpty) {
      // RNS 1.6.0: the advertisement hashmap was MDU-stripped — answer with
      // the first hashmap window (Python searches from segment 0).
      await this._sendHashmapUpdate(null);
    } else if (exhausted) {
      await this._sendHashmapUpdate(/** @type {Uint8Array} */ (lastMapHash));
    }
  }

  /**
   * Sends one RESOURCE part packet. Parts are NOT token-encrypted. They are
   * raw slices of the already-encrypted whole (§10.6 gotcha). `Link.send`
   * honors that because `isLinkPacketUnencrypted(DATA, RESOURCE)` is true.
   * @param {Uint8Array} part
   * @returns {Promise<void>}
   * @private
   */
  async _sendPart(part) {
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.link.linkId,
      contextByte: ContextType.RESOURCE,
      payload: part,
    });
    await this.link.send(packet);
  }

  /**
   * Sender: validates a RESOURCE_PRF (§10.8). Body is `resource_hash(32) ||
   * full_proof(32)`; `full_proof` must equal the pre-computed `expected_proof`.
   * @param {Uint8Array} body
   * @returns {Promise<void>}
   */
  async validateProof(body) {
    if (body.length !== 64) {
      log(
        "Resource",
        `Bad RESOURCE_PRF length ${body.length}`,
        LogLevel.WARNING,
      );
      return;
    }
    // A cancelled/rejected resource must not resume on a stale proof.
    if (
      this.status === ResourceStatus.FAILED ||
      this.status === ResourceStatus.REJECTED ||
      this.status === ResourceStatus.CORRUPT
    ) {
      return;
    }
    const fullProof = body.subarray(32, 64);
    if (
      !bytesEqual(fullProof, /** @type {Uint8Array} */ (this.expectedProof))
    ) {
      log("Resource", "RESOURCE_PRF full_proof mismatch", LogLevel.WARNING);
      this.status = ResourceStatus.FAILED;
      this._setFailed("Resource proof mismatch");
      return;
    }

    // §10.3: a split resource advertises the next segment only after the
    // current segment's proof — at most one segment is in flight, and the
    // transfer completes with the final segment's proof.
    if (this.split && this.segmentIndex < this.totalSegments) {
      log(
        "Resource",
        `Segment ${this.segmentIndex}/${this.totalSegments} proven; advertising next`,
        LogLevel.DEBUG,
      );
      this.link._unregisterOutgoingResource(
        /** @type {Uint8Array} */ (this.hash),
      );
      this.segmentIndex++;
      await this._prepareSegment();
      // A new segment is a fresh transfer: re-arm its retry budget.
      this.retriesLeft = Resource.MAX_RETRIES;
      this.status = ResourceStatus.QUEUED;
      await this._advertiseSegment();
      this.status = ResourceStatus.ADVERTISED;
      return;
    }

    this.status = ResourceStatus.COMPLETE;
    log(
      "Resource",
      "Outgoing resource COMPLETE (proof validated)",
      LogLevel.DEBUG,
    );
    this.dispatchEvent(
      new CustomEvent("complete", { detail: { resource: this } }),
    );
  }

  /**
   * Sender: sends a RESOURCE_HMU carrying the hashmap window after
   * `lastMapHash` (§10.7). Body = `resource_hash(32) ‖ msgpack([segment_index,
   * hashmap_bytes])`. `null` answers a HASHMAP_IS_EMPTY request with segment 0
   * (RNS 1.6.0).
   * @param {Uint8Array|null} lastMapHash
   * @returns {Promise<void>}
   * @private
   */
  async _sendHashmapUpdate(lastMapHash) {
    // RNS 1.6.0: a HASHMAP_IS_EMPTY request has no last map hash — answer
    // with hashmap segment 0 (Python `search_start = 0 if hashmap_is_empty`).
    let segIndex = 0;
    let start = 0;
    if (lastMapHash) {
      const fromIdx = this.hashmap.findIndex((mh) =>
        bytesEqual(mh, lastMapHash),
      );
      if (fromIdx < 0 || (fromIdx + 1) % this.hashmapMaxLen !== 0) {
        // §10.7: a non-boundary index is a sequencing error → cancel.
        log("Resource", "HMU sequencing error; cancelling", LogLevel.WARNING);
        await this.cancel();
        return;
      }
      segIndex = Math.floor((fromIdx + 1) / this.hashmapMaxLen);
      start = (fromIdx + 1) % this.hashmap.length;
    }
    const end = Math.min(start + this.hashmapMaxLen, this.hashmap.length);
    const segment = concatBytes(...this.hashmap.slice(start, end));
    if (!segment.length) {
      log("Resource", "Resource HMU error; cancelling", LogLevel.WARNING);
      await this.cancel();
      return;
    }
    const inner = MicroMsgPack.encode([segIndex, segment]);
    const payload = concatBytes(/** @type {Uint8Array} */ (this.hash), inner);
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.link.linkId,
      contextByte: ContextType.RESOURCE_HMU,
      payload,
    });
    await this.link.send(packet);
  }

  /**
   * Finds the part index whose map_hash equals `mh`. The collision guard
   * guarantees uniqueness within the resource.
   * @param {Uint8Array} mh
   * @returns {number}
   * @private
   */
  _findPartByMapHash(mh) {
    for (let i = 0; i < this.hashmap.length; i++) {
      if (bytesEqual(this.hashmap[i], mh)) return i;
    }
    return -1;
  }

  /**
   * Parses a RESOURCE_REQ body (§10.5).
   * @param {Uint8Array} body
   * @returns {{requested: Uint8Array[], exhausted: boolean, hashmapIsEmpty: boolean, lastMapHash: Uint8Array|null, resourceHash: Uint8Array}}
   * @private
   */
  _parseRequest(body) {
    const hashmapIsEmpty = body[0] === HASHMAP_IS_EMPTY;
    const exhausted = body[0] === HASHMAP_IS_EXHAUSTED;
    let offset = 1;
    /** @type {Uint8Array|null} */
    let lastMapHash = null;
    if (exhausted) {
      lastMapHash = body.slice(1, 5);
      offset = 5;
    }
    const resourceHash = body.slice(offset, offset + 32);
    offset += 32;
    const requested = [];
    for (let i = offset; i + 4 <= body.length; i += 4) {
      requested.push(body.slice(i, i + 4));
    }
    return { requested, exhausted, hashmapIsEmpty, lastMapHash, resourceHash };
  }

  // -----------------------------------------------------------------------
  // Receiver side
  // -----------------------------------------------------------------------

  /**
   * Accepts an inbound RESOURCE_ADV and prepares to receive parts (§10.4/§10.5).
   *
   * @param {import("../transport/link.js").Link} link
   * @param {import("./packet.js").Packet} advertisementPacket
   * @param {object} [options]
   * @param {Bzip2} [options.bz2]
   * @param {number} [options.maxSize] - Reject advertisements whose `t` or `d`
   *   exceeds this (§10.4 bomb defense). Defaults to 32 MiB.
   * @param {number} [options.maxParts] - Reject advertisements whose part count
   *   `n` exceeds this. Defaults to {@link Resource.DEFAULT_MAX_PARTS}.
   * @param {number} [options.maxSegments] - Reject split advertisements whose
   *   total segment count `l` exceeds this. Defaults to
   *   {@link Resource.DEFAULT_MAX_SEGMENTS}.
   * @returns {Promise<Resource|null>} null if the advertisement was rejected.
   */
  static async accept(link, advertisementPacket, options = {}) {
    const adv = ResourceAdvertisement.unpack(advertisementPacket.payload);
    const maxSize = options.maxSize ?? Resource.DEFAULT_MAX_SIZE;
    const maxParts = options.maxParts ?? Resource.DEFAULT_MAX_PARTS;
    const maxSegments = options.maxSegments ?? Resource.DEFAULT_MAX_SEGMENTS;

    // §10.3: a split advertisement must bookkeep sanely — a segment index
    // within bounds and a plausible total count.
    if (adv.l > 1 && (adv.i < 1 || adv.i > adv.l || adv.l > maxSegments)) {
      log(
        "Resource",
        `Rejecting advertisement: bad segment bookkeeping i=${adv.i} l=${adv.l}`,
        LogLevel.WARNING,
      );
      await Resource._sendReject(link, adv.h);
      return null;
    }

    // §10.4 bomb defense. An attacker could advertise a tiny `t` (under the
    // size cap) with a huge `n` and OOM the receiver via the
    // `new Array(n).fill(null)` allocation below, so `n` is validated too:
    //   - it must be positive and under an absolute ceiling, and
    //   - it can never exceed `t` (each part carries at least one byte), and
    //   - it must be consistent with the negotiated link SDU (both ends share
    //     the link MTU), within a 1-part rounding margin.
    const sdu = link.mtu - Resource.HEADER_MAX_SIZE - Resource.IFAC_MIN_SIZE;
    const expectedParts = sdu > 0 ? Math.ceil(adv.t / sdu) : 0;
    const partCountInsane =
      adv.n <= 0 ||
      adv.n > maxParts ||
      adv.n > adv.t ||
      (expectedParts > 0 && adv.n > expectedParts + 1);
    // The sender's hashmap has exactly `n` entries, so a carried fragment
    // longer than `n` map_hashes is malformed (and would let the receiver's
    // hashmap exceed its parts array, shifting every later map_hash match).
    const hashmapOversized = adv.m.length > adv.n * 4;
    if (
      adv.t > maxSize ||
      adv.d > maxSize ||
      partCountInsane ||
      hashmapOversized
    ) {
      log(
        "Resource",
        `Rejecting advertisement: size t=${adv.t} d=${adv.d} n=${adv.n} ` +
          `(cap size=${maxSize} parts=${maxParts}, expected≈${expectedParts})`,
        LogLevel.WARNING,
      );
      await Resource._sendReject(link, adv.h);
      return null;
    }

    const resource = new Resource({ link, bz2: options.bz2 });
    resource.status = ResourceStatus.TRANSFERRING;
    // Python Resource.accept: resume at the window the link's last incoming
    // transfer adapted to, instead of re-learning throughput from 4 parts
    // per round-trip on every transfer.
    if (link.lastResourceWindow) resource.window = link.lastResourceWindow;
    resource.totalSize = adv.t;
    resource.uncompressedSize = adv.d;
    resource.totalParts = adv.n;
    resource.hash = adv.h;
    resource.randomHash = adv.r;
    resource.originalHash = adv.o;
    resource.segmentIndex = adv.i;
    resource.totalSegments = adv.l;
    resource.requestId = adv.q;
    resource.compressed = adv.compressed;
    resource.encrypted = adv.encrypted;
    resource.isRequest = adv.isRequest;
    resource.isResponse = adv.isResponse;
    resource.hasMetadata = adv.hasMetadata;
    resource.appFlag = adv.appFlag;

    resource.parts = new Array(resource.totalParts).fill(null);
    resource.hashmap = Resource._splitHashmap(adv.m);
    resource.receivedCount = 0;
    resource.outstanding = 0;
    resource.lastActivity = Date.now();

    link._registerIncomingResource(resource);
    log(
      "Resource",
      `Accepted advertisement: ${resource.totalParts} parts, compressed=${resource.compressed}` +
        (resource.totalSegments > 1
          ? ` segment ${resource.segmentIndex}/${resource.totalSegments}`
          : ""),
      LogLevel.DEBUG,
    );
    return resource;
  }

  /**
   * Splits a concatenated hashmap fragment into its 4-byte map_hashes.
   * @param {Uint8Array} fragment
   * @returns {Uint8Array[]}
   * @private
   */
  static _splitHashmap(fragment) {
    /** @type {Uint8Array[]} */
    const out = [];
    for (let i = 0; i + 4 <= fragment.length; i += 4) {
      out.push(fragment.slice(i, i + 4));
    }
    return out;
  }

  /**
   * Receiver: builds and sends the next RESOURCE_REQ for missing parts
   * (§10.5). Windowed stop-and-wait for Phase 2. It requests up to `window`
   * outstanding missing parts, then waits for them before requesting more.
   * @returns {Promise<void>}
   */
  async requestNext() {
    if (this.status !== ResourceStatus.TRANSFERRING) return;
    if (this.receivedCount >= this.totalParts) return;
    // §10.7: while waiting for an HMU, no further requests go out
    // (Python `Resource.request_next` returns when `waiting_for_hmu`).
    if (this.waitingForHmu) return;

    // RNS 1.6.0: a hashmap-less advertisement (sender stripped `m` when the
    // packed advertisement exceeded the link MDU) can't request real parts —
    // ask for the initial hashmap window first (Python `HASHMAP_IS_EMPTY`).
    if (this.hashmap.length === 0) {
      this.waitingForHmu = true;
      this.outstanding = 0;
      this.reqSentAt = Date.now();
      this.reqWindowRxd = 0;
      await this._sendRequest([], HASHMAP_IS_EMPTY, null);
      return;
    }

    /** @type {Uint8Array[]} */
    const requested = [];
    /** @type {Uint8Array|null} */
    let lastKnown = null;
    let exhausted = false;

    for (
      let i = 0;
      i < this.hashmap.length && requested.length < this.window;
      i++
    ) {
      if (this.parts[i] === null) {
        requested.push(this.hashmap[i]);
      }
      lastKnown = this.hashmap[i];
    }
    // Exhausted iff there are still-unfilled slots beyond the known hashmap.
    if (this.parts.some((p) => p === null) && requested.length === 0) {
      exhausted = true;
    }

    if (!exhausted && requested.length === 0) return;

    this.outstanding = requested.length;
    this.reqSentAt = Date.now();
    this.reqWindowRxd = 0;
    await this._sendRequest(
      requested,
      exhausted ? HASHMAP_IS_EXHAUSTED : HASHMAP_IS_NOT_EXHAUSTED,
      exhausted ? lastKnown : null,
    );
  }

  /**
   * Receiver: the request window drained while the transfer is healthy.
   * Grow the window toward its ceiling and probe the achieved transfer rate
   * to pick that ceiling (Python `Resource.receive_part` window adaptation).
   * Fast links escalate the ceiling to the large fast window (75 parts per
   * round-trip instead of the initial 4, about 19 times the drain rate, which decides
   * whether concurrent transfers pile up on a busy node). Very slow links
   * are pinned to the small window.
   * @param {number} nowMs Epoch ms of the drain.
   * @private
   */
  _onWindowDrained(nowMs) {
    if (this.window < this.windowMax) {
      this.window++;
      if (this.window - this.windowMin > this.windowFlexibility - 1) {
        this.windowMin++;
      }
    }
    const elapsedSecs = (nowMs - this.reqSentAt) / 1000;
    const rate = elapsedSecs > 0 ? this.reqWindowRxd / elapsedSecs : Infinity;
    if (
      rate > Resource.RATE_FAST &&
      this.fastRateRounds < Resource.FAST_RATE_THRESHOLD
    ) {
      this.fastRateRounds++;
      if (this.fastRateRounds === Resource.FAST_RATE_THRESHOLD) {
        this.windowMax = Resource.WINDOW_MAX_FAST;
      }
    } else if (
      this.fastRateRounds === 0 &&
      rate < Resource.RATE_VERY_SLOW &&
      this.verySlowRateRounds < Resource.VERY_SLOW_RATE_THRESHOLD
    ) {
      this.verySlowRateRounds++;
      if (this.verySlowRateRounds === Resource.VERY_SLOW_RATE_THRESHOLD) {
        this.windowMax = Resource.WINDOW_MAX_VERY_SLOW;
      }
    }
  }

  /**
   * Sends a RESOURCE_REQ (§10.5). `flag` selects HASHMAP_IS_NOT_EXHAUSTED,
   * HASHMAP_IS_EXHAUSTED (body carries `last_map_hash`) or HASHMAP_IS_EMPTY
   * (RNS 1.6.0: no map hashes, request the initial hashmap window).
   * @param {Uint8Array[]} mapHashes
   * @param {number} flag
   * @param {Uint8Array|null} lastMapHash
   * @returns {Promise<void>}
   * @private
   */
  async _sendRequest(mapHashes, flag, lastMapHash) {
    /** @type {Uint8Array[]} */
    const parts = [new Uint8Array([flag])];
    if (flag === HASHMAP_IS_EXHAUSTED && lastMapHash) {
      parts.push(lastMapHash);
    }
    parts.push(/** @type {Uint8Array} */ (this.hash));
    for (const mh of mapHashes) parts.push(mh);
    const payload = concatBytes(...parts);

    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: this.link.linkId,
      contextByte: ContextType.RESOURCE_REQ,
      payload,
    });
    await this.link.send(packet);
  }

  /**
   * Receiver: places an incoming RESOURCE part by matching its 4-byte
   * map_hash against the hashmap (§10.6). Returns true if the part was placed.
   * @param {Uint8Array} chunk
   * @returns {Promise<boolean>}
   */
  async receivePart(chunk) {
    if (
      this.status !== ResourceStatus.TRANSFERRING &&
      this.status !== ResourceStatus.ASSEMBLING
    ) {
      return false;
    }
    const mh = await this._mapHash(chunk);
    for (let i = 0; i < this.hashmap.length; i++) {
      if (this.parts[i] === null && bytesEqual(this.hashmap[i], mh)) {
        this.parts[i] = chunk;
        this.receivedCount++;
        if (this.outstanding > 0) this.outstanding--;
        this.lastActivity = Date.now();
        this.reqWindowRxd += chunk.length;
        this.dispatchEvent(
          new CustomEvent("progress", {
            detail: {
              received: this.receivedCount,
              total: this.totalParts,
              progress: this.getProgress(),
            },
          }),
        );
        if (this.receivedCount >= this.totalParts) {
          await this.assemble();
        } else if (this.outstanding <= 0) {
          // Python Resource window adaptation: the window drained while
          // healthy — grow it, probe the achieved rate to pick the ceiling,
          // then request the next window. This is the transfer's throughput
          // governor: a fixed window of 4 parts per round-trip made large
          // transfers crawl, piling up concurrent transfers (and their
          // buffers) on busy nodes.
          this._onWindowDrained(Date.now());
          await this.requestNext();
        }
        return true;
      }
    }
    return false; // duplicate or unknown part
  }

  /**
   * Receiver: applies a RESOURCE_HMU hashmap continuation (§10.7).
   * @param {Uint8Array} body
   * @returns {Promise<void>}
   */
  async hashmapUpdate(body) {
    const resourceHash = body.slice(0, 32);
    const decoded = MicroMsgPack.decode(body.subarray(32));
    if (!Array.isArray(decoded) || decoded.length < 2) return;
    const segment = decoded[1];
    if (!(segment instanceof Uint8Array)) return;
    const incoming = Resource._splitHashmap(segment);
    // The Python reference pre-allocates its hashmap to exactly
    // `total_parts` and writes by index, so a hashmap continuation can never
    // grow the structure. Push-appending without this cap lets a malicious
    // peer grow the array without bound — and every HMU refreshes
    // `lastActivity`, so the transfer watchdog never cancels the transfer.
    if (this.hashmap.length + incoming.length > this.totalParts) {
      log(
        "Resource",
        `Hashmap update exceeds advertised part count (${this.hashmap.length}+${incoming.length} > ${this.totalParts}); cancelling transfer`,
        LogLevel.WARNING,
      );
      await this.cancel();
      return;
    }
    for (const mh of incoming) this.hashmap.push(mh);
    this.lastActivity = Date.now();
    this.waitingForHmu = false;
    log(
      "Resource",
      `Applied HMU (${this.hashmap.length} map_hashes known) for ${toHex(resourceHash.subarray(0, 8))}…`,
      LogLevel.DEBUG,
    );
    if (this.outstanding <= 0) await this.requestNext();
  }

  /**
   * Receiver: assembles all parts, link-decrypts, strips the prefix, optional
   * decompress, recomputes the integrity hash, and emits the RESOURCE_PRF
   * (§10.8).
   * @returns {Promise<void>}
   */
  async assemble() {
    this.status = ResourceStatus.ASSEMBLING;
    try {
      const encrypted = concatBytes(
        .../** @type {Uint8Array[]} */ (this.parts),
      );
      if (!this.link.token) {
        throw new Error("Link token unavailable; handshake not complete.");
      }
      const decrypted = await this.link.token.decrypt(encrypted);

      // §10.8 step 3: strip & DISCARD the 4-byte prefix (NOT advertisement.r).
      const body = decrypted.subarray(Resource.RANDOM_HASH_SIZE);

      let plaintext = body;
      if (this.compressed) {
        if (!this.bz2) {
          throw new Error(
            "Resource is compressed but no bz2 module was provided",
          );
        }
        // §10.4 bomb defense: bound the output to the advertised `d`.
        plaintext = this.bz2.decompress(body, this.uncompressedSize);
      }

      // §10.8 step 5: SHA-256(plaintext ‖ r) over the prefix-stripped body.
      // When the `x` flag is set the plaintext still includes the metadata
      // prefix at this point — the integrity hash covers the whole blob.
      const recomputed = await Identity.fullHash(
        concatBytes(plaintext, /** @type {Uint8Array} */ (this.randomHash)),
      );
      if (!bytesEqual(recomputed, /** @type {Uint8Array} */ (this.hash))) {
        this.status = ResourceStatus.CORRUPT;
        await this.cancel();
        this._setFailed("Resource integrity check failed");
        return;
      }

      // The proof covers the FULL plaintext (metadata prefix included),
      // so it must be emitted before the prefix is stripped below.
      this.data = plaintext;
      await this._sendProof();

      // §10.4 `x` flag: strip `3-byte BE size ‖ msgpack(metadata)` and expose
      // the decoded value alongside the payload. Only segment 1 of a split
      // resource carries the metadata prefix.
      if (this.hasMetadata && this.segmentIndex === 1) {
        try {
          const metadataSize =
            (plaintext[0] << 16) | (plaintext[1] << 8) | plaintext[2];
          if (3 + metadataSize > plaintext.length) {
            throw new Error(`metadata size ${metadataSize} exceeds plaintext`);
          }
          // Strip first so the payload stays usable even if the metadata
          // bytes fail to decode, then decode defensively.
          this.data = plaintext.subarray(3 + metadataSize);
          this.metadata = MicroMsgPack.decode(
            plaintext.subarray(3, 3 + metadataSize),
          );
        } catch (err) {
          log(
            "Resource",
            `Could not parse resource metadata: ${err}`,
            LogLevel.WARNING,
          );
          this.metadata = undefined;
        }
      }

      this.status = ResourceStatus.COMPLETE;
      // The encrypted part slices are no longer needed once assembled.
      this.parts = [];
      this.link._unregisterIncomingResource(
        /** @type {Uint8Array} */ (this.hash),
      );
      // Python `Link.resource_concluded`: remember the window this transfer
      // adapted to, so the next incoming transfer on the link resumes there.
      if (this.link) this.link.lastResourceWindow = this.window;
      log("Resource", "Incoming resource COMPLETE", LogLevel.DEBUG);
      this.dispatchEvent(
        new CustomEvent("complete", {
          detail: { resource: this, data: this.data },
        }),
      );
    } catch (err) {
      log("Resource", `Assembly failed: ${err}`, LogLevel.ERROR);
      this.status = ResourceStatus.CORRUPT;
      this._setFailed(`Resource assembly failed: ${err}`);
    }
  }

  /**
   * Receiver: emits the RESOURCE_PRF (§10.8).
   * `proof_data = resource_hash(32) ‖ SHA-256(plaintext ‖ resource_hash)(32)`.
   * @returns {Promise<void>}
   * @private
   */
  async _sendProof() {
    const fullProof = await Identity.fullHash(
      concatBytes(
        /** @type {Uint8Array} */ (this.data),
        /** @type {Uint8Array} */ (this.hash),
      ),
    );
    const payload = concatBytes(
      /** @type {Uint8Array} */ (this.hash),
      fullProof,
    );
    const packet = new Packet({
      packetType: PacketType.PROOF,
      destinationType: DestType.LINK,
      destinationHash: this.link.linkId,
      contextByte: ContextType.RESOURCE_PRF,
      payload,
    });
    await this.link.send(packet);
  }

  // -----------------------------------------------------------------------
  // Cancellation (§10.9)
  // -----------------------------------------------------------------------

  /**
   * Cancels the resource. The sender emits RESOURCE_ICL, and the receiver cancels locally
   * (an ordinary receiver cancel does NOT emit RESOURCE_RCL per §10.9).
   * @returns {Promise<void>}
   */
  async cancel() {
    if (this.status === ResourceStatus.COMPLETE) return;
    // Already terminal: `failed` fired once (whenComplete waiters settled);
    // firing it again would double-reject.
    if (
      this.status === ResourceStatus.FAILED ||
      this.status === ResourceStatus.CORRUPT ||
      this.status === ResourceStatus.REJECTED
    ) {
      return;
    }
    const wasSending =
      this.parts.length > 0 && this._prepared && this.hashmap.length > 0;
    // Heuristic: the side that advertised (sender) emits ICL.
    if (wasSending && this.status !== ResourceStatus.NONE) {
      const payload = concatBytes(/** @type {Uint8Array} */ (this.hash));
      const packet = new Packet({
        packetType: PacketType.DATA,
        destinationType: DestType.LINK,
        destinationHash: this.link.linkId,
        contextByte: ContextType.RESOURCE_ICL,
        payload,
      });
      try {
        await this.link.send(packet);
      } catch (err) {
        log(
          "Resource",
          `Failed to send RESOURCE_ICL: ${err}`,
          LogLevel.WARNING,
        );
      }
    }
    this.status = ResourceStatus.FAILED;
    this._setFailed("Resource cancelled");
  }

  /**
   * Receiver: peer (initiator) cancelled via RESOURCE_ICL.
   * @returns {Promise<void>}
   */
  async handleIncomingCancel() {
    this.status = ResourceStatus.FAILED;
    this._setFailed("Remote cancelled the resource (RESOURCE_ICL)");
  }

  /**
   * Sender: peer (receiver) rejected via RESOURCE_RCL.
   * @returns {Promise<void>}
   */
  async handleRejection() {
    this.status = ResourceStatus.REJECTED;
    this._setFailed("Resource rejected by receiver (RESOURCE_RCL)");
  }

  /**
   * Emits a RESOURCE_RCL rejection for a resource hash.
   * @param {import("../transport/link.js").Link} link
   * @param {Uint8Array} resourceHash
   * @returns {Promise<void>}
   * @internal
   */
  static async _sendReject(link, resourceHash) {
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: link.linkId,
      contextByte: ContextType.RESOURCE_RCL,
      payload: resourceHash,
    });
    await link.send(packet);
  }

  /**
   * Resolves when the transfer reaches a terminal state (COMPLETE/FAILED/etc).
   * Rejects if the resource fails rather than completing.
   * @returns {Promise<Resource>}
   */
  whenComplete() {
    return new Promise((resolve, reject) => {
      const onComplete = () => {
        this.removeEventListener("complete", onComplete);
        this.removeEventListener("failed", onFailed);
        resolve(this);
      };
      const onFailed = (/** @type {any} */ e) => {
        this.removeEventListener("complete", onComplete);
        this.removeEventListener("failed", onFailed);
        reject(new Error(e?.detail?.reason ?? "resource failed"));
      };
      if (this.status === ResourceStatus.COMPLETE) return resolve(this);
      if (
        this.status === ResourceStatus.FAILED ||
        this.status === ResourceStatus.CORRUPT ||
        this.status === ResourceStatus.REJECTED
      ) {
        return reject(new Error(`resource already ${this.status}`));
      }
      this.addEventListener("complete", onComplete);
      this.addEventListener("failed", onFailed);
    });
  }

  /**
   * Called by the link when it transitions to CLOSED: the transfer can never
   * complete, so the resource fails and drops its transfer buffers. Without
   * this a torn-down link is retained by its own resource maps, and the
   * buffers (encrypted payload slices on the sender, accumulated received
   * parts on the receiver) leak for the lifetime of the object, which
   * compounds into multi-GB heap growth when links fail in a storm (the
   * lille-oe OOM of 2026-10-17).
   * @param {string} [reason]
   * @returns {void}
   * @internal
   */
  _linkClosed(reason = "Link closed") {
    if (
      this.status === ResourceStatus.COMPLETE ||
      this.status === ResourceStatus.FAILED ||
      this.status === ResourceStatus.CORRUPT ||
      this.status === ResourceStatus.REJECTED
    ) {
      return;
    }
    this.status = ResourceStatus.FAILED;
    this._setFailed(reason);
  }

  /**
   * One watchdog step, driven by the owning link's 1 Hz watchdog tick while
   * the transfer is registered on it (Python `Resource.__watchdog_job`
   * parity, where it runs as a per-resource thread instead).
   *
   * Sender side: an advertisement nobody requested is retried a bounded
   * number of times, then cancelled. A transfer whose part requests dried up
   * is cancelled after the whole retry window (`rtt × traffic-timeout ×
   * max-retries + grace`) elapses with no activity. This also bounds the
   * final proof wait, which Python tightens with `PROOF_TIMEOUT_FACTOR`
   * (the tighter bound only speeds recovery, and the max window already covers
   * it).
   *
   * Receiver side: a part stall longer than `PART_TIMEOUT_FACTOR` × the
   * expected transfer time re-requests the missing parts (resetting the
   * window). Exhausted retries cancel the transfer. Without this, a stalled
   * peer on a keepalive-sustained link (alive at the link layer, wedged at
   * the application layer) held its half-received parts (receiver) or its
   * full payload and encrypted part slices (sender) forever: links whose
   * endpoints keep answering keepalives never go stale, so nothing else
   * would ever release the buffers. Each retried sync cycle then
   * accumulated another stalled transfer, compounding into multi-GB heap
   * growth during sync-failure storms.
   *
   * @param {number} nowMs Current epoch ms (injected for testability).
   * @returns {void}
   * @internal
   */
  _watchdogTick(nowMs) {
    // RTT floor: a loopback/local link measures ~0 and every derived
    // timeout would collapse to the bare grace times, cancelling healthy
    // transfers at the first tick.
    const rttSecs = Math.max(this.link?.rtt ?? 0, 0.5);
    // Link.TRAFFIC_TIMEOUT_FACTOR (6) written numerically — importing Link
    // here would create a module cycle (link.js imports resource.js).
    const trafficTimeout = rttSecs * 6;
    const lastActivitySecs = this.lastActivity / 1000;

    if (this.status === ResourceStatus.ADVERTISED) {
      // ── Sender ──
      if (!this._gotPartRequests) {
        // No part request since the advertisement went out.
        const advTimeout =
          this.advSentAt / 1000 + trafficTimeout + Resource.PROCESSING_GRACE;
        if (nowMs / 1000 >= advTimeout) {
          if (this.retriesLeft > 0) {
            this.retriesLeft--;
            log(
              "Resource",
              "No part requests received, retrying resource advertisement",
              LogLevel.DEBUG,
            );
            this._advertiseSegment().catch((/** @type {Error} */ e) => {
              log(
                "Resource",
                `Advertisement retry failed, cancelling: ${e}`,
                LogLevel.DEBUG,
              );
              this._watchdogCancel("Advertisement retry failed");
            });
          } else {
            this._watchdogCancel(
              "Resource transfer timed out after sending advertisement",
            );
          }
        }
      } else {
        // Parts were flowing; wait out the whole retry window for activity
        // (part requests — and implicitly the final proof) before cancelling.
        // The retry budget already spent widens the wait like the reference's
        // PER_RETRY_DELAY accumulation.
        const maxExtraWait =
          ((Resource.MAX_RETRIES * (Resource.MAX_RETRIES + 1)) / 2) *
          Resource.PER_RETRY_DELAY;
        const maxWaitSecs =
          trafficTimeout * Resource.MAX_RETRIES +
          Resource.SENDER_GRACE_TIME +
          maxExtraWait;
        if (lastActivitySecs + maxWaitSecs <= nowMs / 1000) {
          this._watchdogCancel("Resource timed out waiting for part requests");
        }
      }
      return;
    }

    if (this.status === ResourceStatus.TRANSFERRING) {
      // ── Receiver ──
      const retriesUsed = Resource.MAX_RETRIES - this.retriesLeft;
      // Expected time for the outstanding window: one window round-trip per
      // outstanding part batch (a simplified stand-in for the reference's
      // effective-rate estimate; generous rather than tight).
      const expectedSecs =
        trafficTimeout +
        this.outstanding * rttSecs * Resource.PROOF_TIMEOUT_FACTOR;
      const stallTimeoutSecs =
        lastActivitySecs +
        Resource.PART_TIMEOUT_FACTOR * expectedSecs +
        Resource.RETRY_GRACE_TIME +
        retriesUsed * Resource.PER_RETRY_DELAY;
      if (nowMs / 1000 >= stallTimeoutSecs) {
        if (this.retriesLeft > 0) {
          this.retriesLeft--;
          log(
            "Resource",
            `Timed out waiting for ${this.outstanding} part(s), requesting retry`,
            LogLevel.DEBUG,
          );
          // Shrink the window like the Python reference's stall path — lost
          // parts mean the window outran the link.
          if (this.window > this.windowMin) {
            this.window--;
            if (this.windowMax > this.windowMin) {
              this.windowMax--;
              if (this.windowMax - this.window > this.windowFlexibility - 1) {
                this.windowMax--;
              }
            }
          }
          // Re-request the missing parts: reset the window so requestNext
          // picks up every still-unfilled slot (a lost part would otherwise
          // leave the stop-and-wait window wedged forever).
          this.outstanding = 0;
          this.lastActivity = nowMs;
          this.requestNext().catch(() => {});
        } else {
          this._watchdogCancel("Resource part requests timed out");
        }
      }
    }
  }

  /**
   * Watchdog cancel: fails the resource (dropping its transfer buffers via
   * the shared failure path). Fire-and-forget: the §10.9 ICL a sender
   * cancel emits is best-effort, exactly like every other cancel here.
   * @param {string} reason
   * @private
   */
  _watchdogCancel(reason) {
    log("Resource", reason, LogLevel.DEBUG);
    this.cancel().catch(() => {});
  }

  /**
   * Marks the resource failed: unregisters it from its link's transfer map,
   * drops the transfer buffers (the encrypted part slices on the sender, the
   * accumulated received parts on the receiver, and the sender's payload:
   * nothing can complete once failed), and emits `failed` so
   * `whenComplete()` waiters observe it. Without the unregister, a
   * cancelled/rejected/corrupt resource stayed pinned in the link's map
   * until the link itself closed, and links whose endpoints keep answering
   * keepalives never close.
   * @param {string} reason @private
   */
  _setFailed(reason) {
    if (this.link && this.hash) {
      this.link._unregisterIncomingResource(this.hash);
      this.link._unregisterOutgoingResource(this.hash);
    }
    this.parts = [];
    this.data = undefined;
    this.dispatchEvent(
      new CustomEvent("failed", { detail: { resource: this, reason } }),
    );
  }

  /**
   * Current transfer progress as a float in [0.0, 1.0].
   * @returns {number}
   */
  getProgress() {
    if (this.totalParts === 0) return 0;
    return this.receivedCount / this.totalParts;
  }
}

/**
 * Receiver-side accumulator for the segments of a split Resource (§10.3).
 *
 * Each segment transfers as an independent Resource (own hash, parts and
 * proof) tied to its siblings by the first segment's hash (`o`). The
 * assembler stashes completed segments in order and, when the final segment
 * arrives, produces a synthetic COMPLETE Resource carrying the reassembled
 * payload plus the segment-1 metadata, which the Link routes exactly like
 * a single-segment resource.
 *
 * Split resources transfer segments strictly one at a time (the sender
 * advertises the next only after the current proof), so segments complete
 * in order.
 */
export class SplitResourceAssembler {
  /**
   * @param {Resource} firstSegment - The first accepted segment.
   * @param {object} [options]
   * @param {number} [options.maxTotalSize] - Cap on the reassembled
   *   logical size. The per-segment accept checks bound each transfer, and this
   *   bounds their sum.
   */
  constructor(firstSegment, options = {}) {
    this.link = firstSegment.link;
    this.totalSegments = firstSegment.totalSegments;
    this.originalHash = firstSegment.originalHash;
    this.requestId = firstSegment.requestId;
    this.isRequest = firstSegment.isRequest;
    this.isResponse = firstSegment.isResponse;
    this.maxTotalSize = options.maxTotalSize ?? Resource.DEFAULT_MAX_TOTAL_SIZE;
    /** @type {Uint8Array[]} */ this.segments = [];
    /** @type {any} */ this.metadata = undefined;
    this.received = 0;
    this.bytes = 0;
  }

  /**
   * Records a completed segment and returns a synthetic COMPLETE Resource
   * for the whole transfer when `segment` is the final one, otherwise `null`.
   *
   * @param {Resource} segment - A segment whose `whenComplete()` resolved.
   * @returns {Resource|null}
   */
  add(segment) {
    if (segment.segmentIndex === 1) this.metadata = segment.metadata;
    const data = /** @type {Uint8Array} */ (segment.data);
    this.segments.push(data);
    this.bytes += data.length;
    this.received++;
    if (this.bytes > this.maxTotalSize) {
      throw new Error("Split resource exceeded maximum total size");
    }
    if (segment.segmentIndex !== this.totalSegments) return null;

    const assembled = new Resource({ link: this.link });
    assembled.data = concatBytes(...this.segments);
    assembled.metadata = this.metadata;
    assembled.hasMetadata = this.metadata !== undefined;
    assembled.originalHash = this.originalHash;
    assembled.requestId = this.requestId;
    assembled.isRequest = this.isRequest;
    assembled.isResponse = this.isResponse;
    assembled.segmentIndex = this.totalSegments;
    assembled.totalSegments = this.totalSegments;
    assembled.uncompressedSize = this.bytes;
    assembled.status = ResourceStatus.COMPLETE;
    return assembled;
  }
}
