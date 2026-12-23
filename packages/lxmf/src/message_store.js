/**
 * @module @reticulum/lxmf/src/message_store.js
 * @description In-memory store for propagated LXMF messages on a propagation
 *   node (the Python reference's propagation store).
 *
 * Entries are keyed by `transient_id = SHA-256(lxmf_data)` and serve the
 * client `/get` exchange: list available
 * transient_ids for a recipient, fetch their base `lxmf_data`, and purge
 * acknowledged ones. All ownership checks (a client may only touch messages
 * addressed to it) mirror the Python reference's per-recipient filter.
 */

/* @ts-self-types="../types/src/message_store.d.ts" */

import { toHex } from "@reticulum/core";

/**
 * A stored propagated message.
 *
 * @typedef {Object} PropagationEntry
 * @property {Uint8Array} transientId SHA-256(lxmfData), the dedup and store key.
 * @property {Uint8Array} destinationHash Recipient `lxmf.delivery` hash (16B).
 * @property {Uint8Array} lxmfData Base propagation form (stamp stripped).
 * @property {Uint8Array} stampData The trailing 32-byte stamp, preserved.
 * @property {number} received Unix seconds when stored.
 * @property {number} stampValue Stamp proof-of-work value.
 * @property {number} size Stored byte size (lxmfData + stamp).
 * @property {Set<string>} handledPeers hex peer hashes that already hold this message.
 * @property {Set<string>} unhandledPeers hex peer hashes still needing this message.
 */

/** Seconds per 4-day age-weight unit, matching the Python reference. */
const AGE_WEIGHT_UNIT = 60 * 60 * 24 * 4;

/** Default TTL: none (messages live until the byte cap evicts them), matching
 * the Python reference, which has no message-age TTL, only a byte limit. */
const DEFAULT_MESSAGE_TTL_SECS = null;

/**
 * Transfer weight used to order a sync offer, matching the Python reference:
 * `priority * max(1, age/4days) * size`, ascending. There is no prioritized
 * list yet, so priority is always 1.0. Reused for capacity eviction (where the
 * *highest*-weight entries are culled first, matching the Python reference).
 *
 * @param {PropagationEntry} entry
 * @returns {number}
 */
function weightOf(entry) {
  const ageWeight = Math.max(
    1,
    (Date.now() / 1000 - entry.received) / AGE_WEIGHT_UNIT,
  );
  return ageWeight * entry.size;
}

/**
 * Options for {@link MessageStore}.
 *
 * @typedef {Object} MessageStoreOptions
 * @property {number|null} [storageLimitBytes] Byte cap. When set, the
 *   highest-weight entries are evicted after an add to stay under it.
 *   `null` means unlimited.
 * @property {number|null} [messageTtlSecs] Age TTL. Entries older than this are
 *   pruned by {@link MessageStore#prune}. `null` means no age TTL (the default, since the
 *   Python reference relies on the byte cap alone).
 */

/**
 * In-memory store for propagated LXMF messages on a propagation node, keyed by
 * `transient_id = SHA-256(lxmf_data)`. Serves the client `/get` exchange
 * (list/fetch/purge-acknowledged) and enforces a byte cap plus an optional age
 * TTL (mirrors `LXMRouter.propagation_entries` / `clean_messages`).
 */
export class MessageStore {
  /**
   * @param {MessageStoreOptions} [options]
   */
  constructor({ storageLimitBytes = null, messageTtlSecs = null } = {}) {
    /** @type {Map<string, PropagationEntry>} keyed by hex(transientId). */
    this._entries = new Map();
    /** @type {number|null} */
    this.storageLimitBytes = storageLimitBytes;
    /** @type {number|null} */
    this.messageTtlSecs = messageTtlSecs ?? DEFAULT_MESSAGE_TTL_SECS;
    /** Running total of stored bytes (sum of `entry.size`). */
    this._totalBytes = 0;
  }

  /** @returns {number} number of stored messages. */
  get size() {
    return this._entries.size;
  }

  /** @returns {number} total stored bytes. */
  get totalBytes() {
    return this._totalBytes;
  }

  /**
   * @param {Uint8Array} transientId
   * @returns {boolean}
   */
  has(transientId) {
    return this._entries.has(toHex(transientId));
  }

  /**
   * @param {Uint8Array} transientId
   * @returns {PropagationEntry|null}
   */
  get(transientId) {
    return this._entries.get(toHex(transientId)) ?? null;
  }

  /**
   * Adds an entry. It is a no-op (returns false) if the transient_id is already known.
   *
   * @param {PropagationEntry} entry
   * @returns {boolean} true if inserted, false on duplicate.
   */
  add(entry) {
    const key = toHex(entry.transientId);
    if (this._entries.has(key)) return false;
    entry.handledPeers ??= new Set();
    entry.unhandledPeers ??= new Set();
    this._entries.set(key, entry);
    this._totalBytes += entry.size;
    this._enforceCapacity();
    return true;
  }

  /**
   * Removes an entry unconditionally.
   *
   * @param {Uint8Array} transientId
   * @returns {boolean} true if an entry was removed.
   */
  remove(transientId) {
    const key = toHex(transientId);
    const entry = this._entries.get(key);
    if (!entry) return false;
    this._entries.delete(key);
    this._totalBytes -= entry.size;
    return true;
  }

  /**
   * Removes an entry only if it is owned by `ownerHash` (a client may only
   * purge messages addressed to itself).
   *
   * @param {Uint8Array} transientId
   * @param {Uint8Array} ownerHash
   * @returns {boolean}
   */
  removeForDestination(transientId, ownerHash) {
    const entry = this.get(transientId);
    if (!entry) return false;
    if (toHex(entry.destinationHash) !== toHex(ownerHash)) return false;
    return this.remove(transientId);
  }

  /**
   * Evicts the highest-weight entries until `totalBytes ≤ storageLimitBytes`
   * (weight descending, matching the Python reference). No-op when no cap.
   * @private
   */
  _enforceCapacity() {
    if (this.storageLimitBytes == null) return;
    if (this._totalBytes <= this.storageLimitBytes) return;
    /** @type {{key: string, entry: PropagationEntry, weight: number}[]} */
    const ranked = [];
    for (const [key, entry] of this._entries) {
      ranked.push({ key, entry, weight: weightOf(entry) });
    }
    ranked.sort((a, b) => b.weight - a.weight);
    for (const { key, entry } of ranked) {
      if (this._totalBytes <= this.storageLimitBytes) break;
      this._entries.delete(key);
      this._totalBytes -= entry.size;
    }
  }

  /**
   * Periodic maintenance. Prunes entries older than `messageTtlSecs` (when set)
   * and re-runs capacity enforcement. A runner calls this hourly (the Python
   * reference runs the same cull from its job loop).
   *
   * @returns {{ aged: number }} counts of pruned entries.
   */
  prune() {
    let aged = 0;
    if (this.messageTtlSecs != null) {
      const cutoff = Date.now() / 1000 - this.messageTtlSecs;
      for (const [key, entry] of this._entries) {
        if (entry.received < cutoff) {
          this._entries.delete(key);
          this._totalBytes -= entry.size;
          aged++;
        }
      }
    }
    this._enforceCapacity();
    return { aged };
  }

  /**
   * Lists transient_ids addressed to `destinationHash`, sorted by stored size
   * ascending (matches `message_get_request`'s size-ascending list order).
   *
   * @param {Uint8Array} destinationHash
   * @returns {Uint8Array[]}
   */
  transientIdsForDestination(destinationHash) {
    const hex = toHex(destinationHash);
    /** @type {PropagationEntry[]} */
    const matching = [];
    for (const e of this._entries.values()) {
      if (toHex(e.destinationHash) === hex) matching.push(e);
    }
    matching.sort((a, b) => a.size - b.size);
    return matching.map((e) => e.transientId);
  }

  /**
   * Returns the base `lxmf_data` (stamp stripped) for serving, but only if the
   * entry exists and is owned by `ownerHash`.
   *
   * @param {Uint8Array} transientId
   * @param {Uint8Array} ownerHash
   * @returns {Uint8Array|null}
   */
  serveDataForDestination(transientId, ownerHash) {
    const entry = this.get(transientId);
    if (!entry) return null;
    if (toHex(entry.destinationHash) !== toHex(ownerHash)) return null;
    return entry.lxmfData;
  }

  /**
   * Marks a message as still needed by `peerHash` (unhandled for that peer).
   * Used when a new message is ingested and must be distributed to peers.
   *
   * @param {Uint8Array} transientId
   * @param {Uint8Array} peerHash
   * @returns {boolean}
   */
  markUnhandledForPeer(transientId, peerHash) {
    const entry = this.get(transientId);
    if (!entry) return false;
    const hex = toHex(peerHash);
    entry.unhandledPeers.add(hex);
    entry.handledPeers.delete(hex);
    return true;
  }

  /**
   * Marks a message as already held by `peerHash` (handled), removing it from
   * the peer's unhandled set (`LXMPeer.add_handled_message`).
   *
   * @param {Uint8Array} transientId
   * @param {Uint8Array} peerHash
   * @returns {boolean}
   */
  markHandledForPeer(transientId, peerHash) {
    const entry = this.get(transientId);
    if (!entry) return false;
    const hex = toHex(peerHash);
    entry.handledPeers.add(hex);
    entry.unhandledPeers.delete(hex);
    return true;
  }

  /**
   * Marks every stored message as still needed by `peerHash` (unhandled for
   * that peer). Used as a retroactive catch-up when a peering relationship is
   * established with a node that may not hold our existing backlog: over-
   * offering is safe because the peer only requests the subset it lacks via
   * `/offer` (`LXMRouter.peer` has no backlog enqueue, but restarted Python
   * nodes likewise re-converge from their persisted per-peer sync state).
   *
   * @param {Uint8Array} peerHash
   * @returns {number} number of entries marked unhandled.
   */
  markAllUnhandledForPeer(peerHash) {
    const hex = toHex(peerHash);
    let count = 0;
    for (const e of this._entries.values()) {
      if (!e.unhandledPeers.has(hex)) {
        e.unhandledPeers.add(hex);
        e.handledPeers.delete(hex);
        count++;
      }
    }
    return count;
  }

  /**
   * Lists the unhandled messages for a peer, as
   * `{ transientId, weight, size, entry }` sorted by weight ascending
   * (`LXMPeer.sync` offer ordering). Entries whose stamp value is below
   * `minAcceptedCost` are excluded.
   *
   * @param {Uint8Array} peerHash
   * @param {number} [minAcceptedCost]
   * @returns {{transientId: Uint8Array, weight: number, size: number, entry: PropagationEntry}[]}
   */
  unhandledEntriesForPeer(peerHash, minAcceptedCost = 0) {
    const hex = toHex(peerHash);
    /** @type {{transientId: Uint8Array, weight: number, size: number, entry: PropagationEntry}[]} */
    const out = [];
    for (const e of this._entries.values()) {
      if (!e.unhandledPeers.has(hex)) continue;
      if (e.stampValue < minAcceptedCost) continue;
      out.push({
        transientId: e.transientId,
        weight: weightOf(e),
        size: e.size,
        entry: e,
      });
    }
    out.sort((a, b) => a.weight - b.weight);
    return out;
  }

  /**
   * Exports all entries as serializable records (Sets → arrays) for the
   * `@reticulum/node` FS adapter. The hex-keyed Sets are kept as arrays so the
   * payload round-trips through msgpack cleanly.
   *
   * @returns {Array<{ transientId: Uint8Array, destinationHash: Uint8Array, lxmfData: Uint8Array, stampData: Uint8Array, received: number, stampValue: number, size: number, handledPeers: string[], unhandledPeers: string[] }>}
   */
  exportRecords() {
    /** @type {any[]} */
    const out = [];
    for (const e of this._entries.values()) {
      out.push({
        transientId: new Uint8Array(e.transientId),
        destinationHash: new Uint8Array(e.destinationHash),
        lxmfData: new Uint8Array(e.lxmfData),
        stampData: new Uint8Array(e.stampData),
        received: e.received,
        stampValue: e.stampValue,
        size: e.size,
        handledPeers: Array.from(e.handledPeers),
        unhandledPeers: Array.from(e.unhandledPeers),
      });
    }
    return out;
  }

  /**
   * Replaces the store with the given records (arrays → Sets). Used on load.
   * Re-computes `totalBytes`. Does NOT re-run capacity eviction (the caller
   * must call {@link prune} afterwards if limits may have changed).
   *
   * @param {Array<{ transientId: Uint8Array, destinationHash: Uint8Array, lxmfData: Uint8Array, stampData: Uint8Array, received: number, stampValue: number, size: number, handledPeers: string[], unhandledPeers: string[] }>} records
   */
  importRecords(records) {
    this._entries.clear();
    this._totalBytes = 0;
    for (const r of records) {
      const entry = {
        transientId: new Uint8Array(r.transientId),
        destinationHash: new Uint8Array(r.destinationHash),
        lxmfData: new Uint8Array(r.lxmfData),
        stampData: new Uint8Array(r.stampData),
        received: r.received,
        stampValue: r.stampValue,
        size: r.size,
        handledPeers: new Set(r.handledPeers ?? []),
        unhandledPeers: new Set(r.unhandledPeers ?? []),
      };
      this._entries.set(toHex(entry.transientId), entry);
      this._totalBytes += entry.size;
    }
  }
}
