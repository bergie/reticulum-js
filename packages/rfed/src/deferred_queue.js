/**
 * @file deferred_queue.js
 * @description The v3 deferred queue: what could not be delivered live waits
 *   in the node's queue under the device (RFed §3.5, §4.3, §10).
 *
 * A queue entry is one item (a post, or a Distro message in later phases)
 * queued for one device under one channel. Entries live 7 days (§10). A pull
 * hands out the oldest first, in pages of at most 25 items (the tier's
 * `deferred_pull_batch_limit`) and 1,048,511 bytes, the items counted as
 * msgpack packs them (§3.5). An item that does not fit ends the page, and one
 * larger than a page goes alone.
 *
 * A page is taken off the queue only when the Resource that carries it is
 * proven (§3.5). If it is not proven the items stay queued, at the front.
 * The same holds for the live-delivery path (§3.4): the node queues an item
 * when its push is not confirmed.
 *
 * Limits (§10): for one device, as many entries as its tier allows (256, or
 * 1024 for a VIP), and 4096 in all. When a device's queue is full its oldest
 * entry is dropped, and when the whole queue is full, the oldest entry of the
 * device that holds the most is dropped.
 */

import { toHex } from "@reticulum/core";
import { GLOBAL_QUEUE_LIMIT, QUEUE_ENTRY_EXPIRY_SECS } from "./constants.js";

/** A queued item awaiting one device.
 * @typedef {Object} QueueEntry
 * @property {number} seq - Monotonic identity within the queue (front/back
 *   restoration, §3.5 "at the front").
 * @property {string} deviceHex - The Device Address (hex).
 * @property {Uint8Array} channelHash - Channel hash or Distro Address.
 * @property {Uint8Array} item - The item bytes (a post, or a Distro message
 *   later).
 * @property {number} enqueued - Unix seconds of enqueueing (§10: 7 days).
 */

/** A megabyte, as the spec's pull-page limit is laid out (§3.5). */
export const MEGABYTE = 1_000_000;

export class DeferredQueue {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.globalLimit] Cap across all devices (§10: 4096).
   */
  constructor({ globalLimit = GLOBAL_QUEUE_LIMIT } = {}) {
    /** hex(device) → Map<hex(channel), QueueEntry[]> */
    this._byDevice = new Map();
    this._seq = 0;
    this.globalLimit = globalLimit;
  }

  /** Total entries across all devices (§10: 4096 in all). */
  get total() {
    let n = 0;
    for (const perChannel of this._byDevice.values()) {
      for (const /** @type {QueueEntry[]} */ entries of perChannel.values())
        n += entries.length;
    }
    return n;
  }

  /**
   * Queues an item for a device under a channel, applying the device's tier
   * limit and the whole-queue cap (§10). Always enqueues: when the device's
   * queue is full its oldest entry is dropped, and when the whole queue is full,
   * the oldest entry of the device that holds the most is dropped.
   *
   * @param {Uint8Array} deviceAddress - 16-byte Device Address.
   * @param {Uint8Array} channelHash - 16-byte channel hash or Distro Address.
   * @param {Uint8Array} item
   * @param {number} [deviceLimit] The device tier's `deferredQueueLimit`
   *   (§10: 256, or 1024 for a VIP).
   * @returns {QueueEntry}
   */
  enqueue(deviceAddress, channelHash, item, deviceLimit = 256) {
    const deviceHex = toHex(deviceAddress);
    const channelHex = toHex(channelHash);
    let perChannel = this._byDevice.get(deviceHex);
    if (!perChannel) {
      perChannel = new Map();
      this._byDevice.set(deviceHex, perChannel);
    }
    let entries = perChannel.get(channelHex);
    if (!entries) {
      entries = [];
      perChannel.set(channelHex, entries);
    }
    /** @type {QueueEntry} */
    const entry = {
      seq: this._seq++,
      deviceHex,
      channelHash: new Uint8Array(channelHash),
      item: new Uint8Array(item),
      enqueued: nowSecs(),
    };
    entries.push(entry);

    // Device limit: drop the device's oldest entry (across its channels).
    if (this._deviceCount(deviceHex) > deviceLimit) {
      this._dropOldestOfDevice(deviceHex);
    }
    // Whole-queue cap: drop the oldest entry of the device holding the most.
    if (this.total > this.globalLimit) {
      this._dropOldestOfBusiestDevice();
    }
    return entry;
  }

  /**
   * Builds one pull page for a device and channel: the oldest entries first,
   * up to `maxItems` items and `maxBytes` of packed answer (§3.5). Returns
   * `null` when nothing is queued. The page is NOT removed. The caller
   * confirms it (on the Resource's proof) with {@link confirmTake}, or puts
   * it back at the front with {@link releaseTo}.
   *
   * @param {Uint8Array} deviceAddress
   * @param {Uint8Array} channelHash
   * @param {number} maxItems - The tier's `deferred_pull_batch_limit` (§10).
   * @param {number} maxBytes - The page byte cap (§3.5: 1,048,511).
   * @returns {{ posts: Uint8Array[], entries: QueueEntry[] }|null}
   */
  peekBatch(deviceAddress, channelHash, maxItems, maxBytes) {
    const deviceHex = toHex(deviceAddress);
    const channelHex = toHex(channelHash);
    const entries = this._byDevice.get(deviceHex)?.get(channelHex) ?? [];
    if (entries.length === 0) return null;

    const posts = [];
    const taken = [];
    for (const entry of entries) {
      if (taken.length >= maxItems) break;
      // The answer [true, [post…], more] must fit the page byte cap (§3.5).
      if (packedPageBytes([...taken, entry]) > maxBytes) {
        if (taken.length === 0) {
          // One larger than a page goes alone (§3.5).
          posts.push(entry.item);
          taken.push(entry);
        }
        break;
      }
      posts.push(entry.item);
      taken.push(entry);
    }
    return { posts, entries: taken };
  }

  /**
   * Removes the entries of a proven page from the queue (§3.5).
   *
   * @param {QueueEntry[]} entries
   */
  confirmTake(entries) {
    const bySeq = new Set(entries.map((e) => e.seq));
    for (const entry of entries) {
      const perChannel = this._byDevice.get(entry.deviceHex);
      const channelHex = toHex(entry.channelHash);
      const list = perChannel?.get(channelHex);
      if (!list) continue;
      const idx = list.findIndex(
        (/** @type {QueueEntry} */ e) => e.seq === entry.seq,
      );
      if (idx >= 0) list.splice(idx, 1);
      if (list.length === 0) {
        perChannel?.delete(channelHex);
        if (perChannel && perChannel.size === 0)
          this._byDevice.delete(entry.deviceHex);
      }
    }
    void bySeq;
  }

  /**
   * Puts entries back at the front of their queues, in their original order
   * (§3.5: an unproven page's items stay queued, at the front).
   *
   * @param {QueueEntry[]} entries
   */
  releaseTo(entries) {
    const grouped = new Map(); // deviceHex → Map<channelHex, entries[]>
    for (const entry of entries) {
      const channelHex = toHex(entry.channelHash);
      let perChannel = grouped.get(entry.deviceHex);
      if (!perChannel) {
        perChannel = new Map();
        grouped.set(entry.deviceHex, perChannel);
      }
      let list = perChannel.get(channelHex);
      if (!list) {
        list = [];
        perChannel.set(channelHex, list);
      }
      list.push(entry);
    }
    for (const [deviceHex, perChannel] of grouped) {
      const deviceQueues = this._byDevice.get(deviceHex) ?? new Map();
      this._byDevice.set(deviceHex, deviceQueues);
      for (const [channelHex, list] of perChannel) {
        const existing = deviceQueues.get(channelHex) ?? [];
        // Front, original order: filter out any duplicates of these seqs.
        const takenSeqs = new Set(
          list.map((/** @type {QueueEntry} */ e) => e.seq),
        );
        const rest = existing.filter(
          (/** @type {QueueEntry} */ e) => !takenSeqs.has(e.seq),
        );
        rest.unshift(...list);
        deviceQueues.set(channelHex, rest);
      }
    }
  }

  /**
   * How many entries wait for a device under each channel or Distro, for hello
   * answer list 4 (§3.2), ordered by first-queued.
   *
   * @param {Uint8Array} deviceAddress
   * @returns {Array<[Uint8Array, number]>}
   */
  countsFor(deviceAddress) {
    const deviceHex = toHex(deviceAddress);
    const perChannel = this._byDevice.get(deviceHex);
    if (!perChannel) return [];
    /** @type {Array<[Uint8Array, number]>} */
    const out = [];
    for (const [_channelHex, entries] of perChannel) {
      if (entries.length === 0) continue;
      out.push([new Uint8Array(entries[0].channelHash), entries.length]);
    }
    out.sort((a, b) => {
      const firstA = perChannel.get(toHex(a[0]))?.[0]?.seq ?? 0;
      const firstB = perChannel.get(toHex(b[0]))?.[0]?.seq ?? 0;
      return firstA - firstB;
    });
    return out;
  }

  /**
   * How many entries wait for a device under one channel or Distro.
   * @param {Uint8Array} deviceAddress
   * @param {Uint8Array} channelHash
   * @returns {number}
   */
  pendingForChannel(deviceAddress, channelHash) {
    const perChannel = this._byDevice.get(toHex(deviceAddress));
    return perChannel?.get(toHex(channelHash))?.length ?? 0;
  }

  /** Whether anything at all waits for a device. */
  /** @param {Uint8Array} deviceAddress @returns {boolean} */
  hasPending(deviceAddress) {
    return this.countsFor(deviceAddress).length > 0;
  }

  /**
   * Removes every entry queued for a device. Used only where the standard
   * says a queue ends with its device (never on unsubscribe or forget, per
   * §3.5 and §3.6, so nothing queued is deleted).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {number}
   */
  dropDevice(deviceAddress) {
    const deviceHex = toHex(deviceAddress);
    const perChannel = this._byDevice.get(deviceHex);
    if (!perChannel) return 0;
    let n = 0;
    for (const list of perChannel.values()) n += list.length;
    this._byDevice.delete(deviceHex);
    return n;
  }

  /**
   * Serializes to plain records (persistence is a runner concern), and entries
   * come out in enqueue order per (device, channel).
   *
   * @returns {Array<{ deviceHex: string, channelHash: Uint8Array, item: Uint8Array, enqueued: number }>}
   */
  exportRecords() {
    const out = [];
    for (const perChannel of this._byDevice.values()) {
      for (const entries of perChannel.values()) {
        for (const e of entries) {
          out.push({
            deviceHex: e.deviceHex,
            channelHash: new Uint8Array(e.channelHash),
            item: new Uint8Array(e.item),
            enqueued: e.enqueued,
          });
        }
      }
    }
    return out;
  }

  /**
   * Replaces the queue with the given records (direct population, used on
   * load).
   *
   * @param {Array<{ deviceHex: string, channelHash: Uint8Array, item: Uint8Array, enqueued: number }>} records
   */
  importRecords(records) {
    this._byDevice = new Map();
    for (const r of records) {
      let perChannel = this._byDevice.get(r.deviceHex);
      if (!perChannel) {
        perChannel = new Map();
        this._byDevice.set(r.deviceHex, perChannel);
      }
      const channelHex = toHex(r.channelHash);
      let entries = perChannel.get(channelHex);
      if (!entries) {
        entries = [];
        perChannel.set(channelHex, entries);
      }
      entries.push({
        seq: this._seq++,
        deviceHex: r.deviceHex,
        channelHash: new Uint8Array(r.channelHash),
        item: new Uint8Array(r.item),
        enqueued: r.enqueued ?? nowSecs(),
      });
    }
  }

  /**
   * 7-day entry expiry (§10). Entries leave the queue when pulled or when
   * they expire, and nothing else removes them.
   *
   * @param {number} [now] Unix seconds override.
   * @returns {{ expired: number }}
   */
  prune(now = nowSecs()) {
    let expired = 0;
    for (const [deviceHex, perChannel] of this._byDevice) {
      for (const [
        channelHex,
        /** @type {QueueEntry[]} */ entries,
      ] of perChannel) {
        const kept = entries.filter(
          (/** @type {QueueEntry} */ e) =>
            now - e.enqueued < QUEUE_ENTRY_EXPIRY_SECS,
        );
        expired += entries.length - kept.length;
        if (kept.length === 0) perChannel.delete(channelHex);
        else perChannel.set(channelHex, kept);
      }
      if (perChannel.size === 0) this._byDevice.delete(deviceHex);
    }
    return { expired };
  }

  /** @param {string} deviceHex @returns {number} @private */
  _deviceCount(deviceHex) {
    let n = 0;
    for (const list of this._byDevice.get(deviceHex)?.values() ?? []) {
      n += list.length;
    }
    return n;
  }

  /** @private */
  /** @param {string} deviceHex @private */
  _dropOldestOfDevice(deviceHex) {
    let oldest = null;
    for (const /** @type {QueueEntry[]} */ entries of this._byDevice
      .get(deviceHex)
      ?.values() ?? []) {
      if (entries.length > 0 && (!oldest || entries[0].seq < oldest.seq)) {
        oldest = entries[0];
      }
    }
    if (oldest)
      this._removeBySeq(deviceHex, toHex(oldest.channelHash), oldest.seq);
  }

  /** @private */
  /** @private */
  _dropOldestOfBusiestDevice() {
    let busiest = null;
    let bestCount = 0;
    for (const [deviceHex, perChannel] of this._byDevice) {
      let n = 0;
      for (const /** @type {QueueEntry[]} */ entries of perChannel.values())
        n += entries.length;
      if (n > bestCount) {
        bestCount = n;
        busiest = deviceHex;
      }
    }
    if (busiest) this._dropOldestOfDevice(busiest);
  }

  /** @private */
  /** @param {string} deviceHex @param {string} channelHex @param {number} seq @private */
  _removeBySeq(deviceHex, channelHex, seq) {
    const list = this._byDevice.get(deviceHex)?.get(channelHex);
    if (!list) return;
    const idx = list.findIndex((/** @type {QueueEntry} */ e) => e.seq === seq);
    if (idx >= 0) list.splice(idx, 1);
    if (list.length === 0) {
      this._byDevice.get(deviceHex)?.delete(channelHex);
      if (this._byDevice.get(deviceHex)?.size === 0)
        this._byDevice.delete(deviceHex);
    }
  }
}

/**
 * The packed size of a pull-page answer `[true, [post…], more]` for the
 * items taken so far, with items counted as msgpack packs them (§3.5).
 *
 * @param {Uint8Array[]} taken
 * @returns {number}
 */
function packedPageBytes(taken) {
  // fixarray(3) + true + array-of-posts header + each bin + more bool.
  let total = 3 + 1;
  for (const post of taken) total += packedBinSize(post.length);
  return total;
}

/** @param {number} byteLength */
function packedBinSize(byteLength) {
  if (byteLength <= 255) return 2 + byteLength;
  return 3 + byteLength; // bin16 header
}

/** @returns {number} Unix seconds. */
export function nowSecs() {
  return Date.now() / 1000;
}
