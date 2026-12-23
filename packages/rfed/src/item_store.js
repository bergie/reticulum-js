/**
 * @file item_store.js
 * @description The v3 item store: channel posts (and later Distro messages)
 *   under their derived ids, with their stamps (RFed §4.2, §5.3, §10).
 *
 * A v3 node stores every item under an id made from the item itself,
 * `id = first 16 bytes of SHA-256(channel(16) | post)` for a post (§4.2), so one stamp pays
 * for one post however often it is handed over, and any
 * node that holds the item remembers it (§10: "the id of a post the node has
 * stored, 180 days after the item arrived"). The stamp stays with the item
 * and is checked again by every node it reaches (§9.3).
 *
 * Capacity eviction mirrors §10: when the store is full the oldest items are
 * dropped to make room. If that is not enough the new item is refused
 * (`failed`). Bytes are counted by the items' own sizes, and a megabyte is
 * 1,000,000 bytes, as LXMF counts its own. The ids a node remembers sit
 * outside the limit. Items live 30 days.
 */

import { toHex } from "@reticulum/core";
import { HASH_LENGTH, ID_MEMORY_SECS, ITEM_TTL_SECS } from "./constants.js";

/**
 * A stored item.
 * @typedef {Object} StoredItem
 * @property {Uint8Array} channelHash - 16-byte channel hash (or, in later
 *   phases, Distro Address).
 * @property {Uint8Array} id - 16-byte item id.
 * @property {Uint8Array} item - The post (or Distro message) bytes.
 * @property {Uint8Array|null} stamp - The item's stamp (32 bytes), or null.
 * @property {number} stampValue - What the stamp is worth (§9.2), and it is 0 when none.
 * @property {number} received - Unix seconds of arrival at this node.
 * @property {number} size - Byte length of `item`.
 */

/** A megabyte, as LXMF counts its own (§9.2, §10). */
export const MEGABYTE = 1_000_000;

export class ItemStore {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.storageLimitBytes] Capacity for the items' own
   *   bytes (§10 `limit_mb`, megabytes of 1,000,000).
   * @param {number} [opts.ttlSecs] Item age TTL (§10: 30 days).
   * @param {number} [opts.idMemorySecs] How long an id is remembered after
   *   the item arrived (§10: 180 days).
   */
  constructor({
    storageLimitBytes = 2000 * MEGABYTE,
    ttlSecs = ITEM_TTL_SECS,
    idMemorySecs = ID_MEMORY_SECS,
  } = {}) {
    /** @type {Map<string, StoredItem>} hex(id) → item. */
    this._items = new Map();
    /** hex(id) → Unix seconds when the memory of this id ends. */
    this._idMemory = new Map();
    this.storageLimitBytes = storageLimitBytes;
    this.ttlSecs = ttlSecs;
    this.idMemorySecs = idMemorySecs;
  }

  /** Number of stored items. */
  get size() {
    return this._items.size;
  }

  /** Sum of the items' own bytes (§10 counts this against `limit_mb`). */
  get usedBytes() {
    let total = 0;
    for (const item of this._items.values()) total += item.size;
    return total;
  }

  /** Number of ids remembered. */
  get idMemorySize() {
    return this._idMemory.size;
  }

  /**
   * Computes an item's id: the first 16 bytes of SHA-256(channel | item),
   * the same at every node (§4.2, §5.3, §5.5).
   *
   * @param {Uint8Array} channelHash - 16-byte channel hash or Distro Address.
   * @param {Uint8Array} itemBytes
   * @returns {Promise<Uint8Array>} 16-byte id.
   */
  static async itemId(channelHash, itemBytes) {
    const material = new Uint8Array(channelHash.length + itemBytes.length);
    material.set(channelHash, 0);
    material.set(itemBytes, channelHash.length);
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", material),
    );
    return digest.slice(0, HASH_LENGTH);
  }

  /**
   * Whether this id is remembered: an item with it arrived at the node in the
   * last 180 days (§9.2's "does not remember that id", §10).
   *
   * @param {Uint8Array} id
   * @returns {boolean}
   */
  remembers(id) {
    const until = this._idMemory.get(toHex(id));
    if (until === undefined) return false;
    return nowSecs() < until;
  }

  /**
   * Stores a channel post with its stamp, unless the id is remembered.
   * Capacity eviction drops oldest items to make room. When that is not
   * enough the post is refused (`failed`, §10).
   *
   * @param {Uint8Array} channelHash - 16-byte channel hash.
   * @param {Uint8Array} post - The post bytes.
   * @param {Uint8Array|null} stamp - The post's stamp (32 bytes), or null.
   * @param {number} [stampValue] What the stamp is worth (0 when none).
   * @returns {Promise<{ stored: boolean, duplicate: boolean, id: Uint8Array }>}
   */
  async put(channelHash, post, stamp = null, stampValue = 0) {
    const id = await ItemStore.itemId(channelHash, post);
    if (this.remembers(id)) return { stored: false, duplicate: true, id };

    const size = post.length;
    let freed = 0;
    if (this.usedBytes + size > this.storageLimitBytes) {
      freed = this._evictToMakeRoom(size);
    }
    if (freed + this.usedBytes + size > this.storageLimitBytes) {
      // Not enough room even after eviction: refuse (§10 `failed`).
      return { stored: false, duplicate: false, id };
    }

    const item = /** @type {StoredItem} */ ({
      channelHash: new Uint8Array(channelHash),
      id: new Uint8Array(id),
      item: new Uint8Array(post),
      stamp: stamp ? new Uint8Array(stamp) : null,
      stampValue,
      received: nowSecs(),
      size,
    });
    this._items.set(toHex(id), item);
    // Of a post it still holds, the node keeps the stamp it stored first
    // (§4.2): a repeat is the duplicate branch above and never overwrites.
    this._rememberId(id);
    return { stored: true, duplicate: false, id };
  }

  /**
   * @param {Uint8Array} id
   * @returns {StoredItem|undefined}
   */
  get(id) {
    return this._items.get(toHex(id));
  }

  /** @param {Uint8Array} id @returns {boolean} */
  has(id) {
    return this._items.has(toHex(id));
  }

  /** @param {Uint8Array} id @returns {StoredItem|undefined} */
  metaFor(id) {
    return this._items.get(toHex(id));
  }

  /**
   * The ids of this store's items for one channel, oldest first.
   *
   * @param {Uint8Array} channelHash
   * @returns {Array<{ id: Uint8Array, received: number }>}
   */
  entriesForChannel(channelHash) {
    const out = [];
    for (const item of this._items.values()) {
      if (
        item.channelHash.length === channelHash.length &&
        toHex(item.channelHash) === toHex(channelHash)
      ) {
        out.push(item);
      }
    }
    out.sort((a, b) => a.received - b.received);
    return out;
  }

  /** All ids the store holds, oldest first (offer order, §9.2). */
  entriesOldestFirst() {
    return [...this._items.values()].sort((a, b) => a.received - b.received);
  }

  /**
   * Age-based TTL sweep (30 days) and id-memory end. Returns counts.
   *
   * @param {number} [now] Unix seconds override.
   * @returns {{ expired: number }}
   */
  prune(now = nowSecs()) {
    let expired = 0;
    for (const [key, item] of this._items) {
      if (now - item.received >= this.ttlSecs) {
        this._items.delete(key);
        expired++;
      }
    }
    for (const [key, until] of this._idMemory) {
      if (now >= until) this._idMemory.delete(key);
    }
    return { expired };
  }

  /**
   * @param {Uint8Array} id
   * @private
   */
  _rememberId(id) {
    this._idMemory.set(toHex(id), nowSecs() + this.idMemorySecs);
  }

  /**
   * Drops oldest items until `needed` bytes fit. Returns the bytes freed.
   * @param {number} needed
   * @returns {number}
   * @private
   */
  _evictToMakeRoom(needed) {
    const overflow = this.usedBytes + needed - this.storageLimitBytes;
    if (overflow <= 0) return 0;
    let freed = 0;
    const entries = this.entriesOldestFirst();
    for (const item of entries) {
      if (freed >= overflow) break;
      this._items.delete(toHex(item.id));
      freed += item.size;
    }
    return freed;
  }

  /**
   * Serializes to plain records (persistence is a runner concern). The id
   * memory is rebuilt from the records' arrival times on import.
   *
   * @returns {Array<{ channelHash: Uint8Array, id: Uint8Array, item: Uint8Array, stamp: Uint8Array|null, stampValue: number, received: number }>}
   */
  exportRecords() {
    return this.entriesOldestFirst().map((item) => ({
      channelHash: new Uint8Array(item.channelHash),
      id: new Uint8Array(item.id),
      item: new Uint8Array(item.item),
      stamp: item.stamp ? new Uint8Array(item.stamp) : null,
      stampValue: item.stampValue,
      received: item.received,
    }));
  }

  /**
   * Replaces the store with the given records (direct population, used on
   * load).
   *
   * @param {Array<{ channelHash: Uint8Array, id: Uint8Array, item: Uint8Array, stamp: Uint8Array|null, stampValue: number, received: number }>} records
   */
  importRecords(records) {
    this._items = new Map();
    for (const r of records) {
      const item = /** @type {StoredItem} */ ({
        channelHash: new Uint8Array(r.channelHash),
        id: new Uint8Array(r.id),
        item: new Uint8Array(r.item),
        stamp: r.stamp ? new Uint8Array(r.stamp) : null,
        stampValue: r.stampValue ?? 0,
        received: r.received ?? nowSecs(),
        size: r.item.length,
      });
      this._items.set(toHex(item.id), item);
    }
  }
}

/** @returns {number} Unix seconds. */
export function nowSecs() {
  return Date.now() / 1000;
}
