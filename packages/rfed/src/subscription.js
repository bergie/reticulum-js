/**
 * @file subscription.js
 * @description The v3 subscription table (RFed §4.1, §10).
 *
 * A node knows a channel as a 16-byte hash and nothing more (§4). For each
 * device (its 16-byte Device Address, the caller of the link, §3.1) it keeps
 * the channel hashes the device subscribed to, each with its wake flag
 * (§4.1: "wake me for a post I could not be given live").
 *
 * A subscription ends 30 days after the device's last hello at the node
 * (§10). The hello is the one thing that renews it, and it renews all of a
 * device's registrations at once (§10). A subscription that ends deletes
 * nothing that is queued (§3.5, §10): a pull hands it over whatever the
 * device still has registered here.
 */

import { toHex } from "@reticulum/core";
import { SUBSCRIPTION_EXPIRY_SECS } from "./constants.js";

/**
 * A subscription.
 * @typedef {Object} Subscription
 * @property {Uint8Array} deviceAddress - 16-byte Device Address.
 * @property {Uint8Array} channelHash - 16-byte channel hash.
 * @property {boolean} wake - The subscription's wake flag (§4.1).
 * @property {number} added - Unix seconds of first subscribing.
 */

export class SubscriptionTable {
  constructor() {
    /** hex(device) → { lastHelloSec, channels: Map<hex(channel), Subscription> } */
    this._byDevice = new Map();
  }

  /**
   * Adds or changes one subscription (§4.1: makes the caller a subscriber,
   * or changes its wake flag).
   *
   * @param {Uint8Array} deviceAddress
   * @param {Uint8Array} channelHash
   * @param {boolean} wake
   */
  subscribe(deviceAddress, channelHash, wake) {
    const deviceHex = toHex(deviceAddress);
    const channelHex = toHex(channelHash);
    let device = this._byDevice.get(deviceHex);
    if (!device) {
      device = { lastHelloSec: nowSecs(), channels: new Map() };
      this._byDevice.set(deviceHex, device);
    }
    const existing = device.channels.get(channelHex);
    if (existing) {
      existing.wake = wake;
      return existing;
    }
    const sub = /** @type {Subscription} */ ({
      deviceAddress: new Uint8Array(deviceAddress),
      channelHash: new Uint8Array(channelHash),
      wake,
      added: nowSecs(),
    });
    device.channels.set(channelHex, sub);
    return sub;
  }

  /**
   * Ends one subscription. Answers true also when there was nothing to end
   * (§4.1).
   *
   * @param {Uint8Array} deviceAddress
   * @param {Uint8Array} channelHash
   * @returns {boolean} Whether something was removed.
   */
  unsubscribe(deviceAddress, channelHash) {
    const device = this._byDevice.get(toHex(deviceAddress));
    if (!device) return false;
    return device.channels.delete(toHex(channelHash));
  }

  /** @param {Uint8Array} deviceAddress @param {Uint8Array} channelHash */
  has(deviceAddress, channelHash) {
    return (
      this._byDevice
        .get(toHex(deviceAddress))
        ?.channels.has(toHex(channelHash)) ?? false
    );
  }

  /**
   * The wake flag of a subscription (§4.1). False when not subscribed.
   * @param {Uint8Array} deviceAddress
   * @param {Uint8Array} channelHash
   * @returns {boolean}
   */
  wakeFlag(deviceAddress, channelHash) {
    return (
      this._byDevice.get(toHex(deviceAddress))?.channels.get(toHex(channelHash))
        ?.wake ?? false
    );
  }

  /**
   * A device's channels here, each with its wake flag, for hello answer list 1
   * (§3.2).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {Array<[Uint8Array, boolean]>}
   */
  channelsFor(deviceAddress) {
    const device = this._byDevice.get(toHex(deviceAddress));
    if (!device) return [];
    return [...device.channels.values()].map((sub) => [
      new Uint8Array(sub.channelHash),
      sub.wake,
    ]);
  }

  /**
   * All subscribers of one channel, for the Channel Fanout (§4.3): the
   * poster's own device included.
   *
   * @param {Uint8Array} channelHash
   * @returns {Array<{ deviceAddress: Uint8Array, wake: boolean }>}
   */
  subscribersFor(channelHash) {
    const channelHex = toHex(channelHash);
    /** @type {Array<{ deviceAddress: Uint8Array, wake: boolean }>} */
    const out = [];
    for (const device of this._byDevice.values()) {
      const sub = device.channels.get(channelHex);
      if (sub) {
        out.push({
          deviceAddress: new Uint8Array(sub.deviceAddress),
          wake: sub.wake,
        });
      }
    }
    return out;
  }

  /**
   * The hello renews everything the device has registered here (§3.2, §10):
   * the 30 days of its subscriptions count again from now.
   *
   * @param {Uint8Array} deviceAddress
   */
  renew(deviceAddress) {
    const device = this._byDevice.get(toHex(deviceAddress));
    if (device) device.lastHelloSec = nowSecs();
  }

  /** @param {Uint8Array} deviceAddress @returns {number|undefined} */
  lastHello(deviceAddress) {
    return this._byDevice.get(toHex(deviceAddress))?.lastHelloSec;
  }

  /**
   * Removes every subscription of a device (Forget me, §3.6). Entries queued
   * under its channels stay until they expire (§3.5).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {number} Subscriptions removed.
   */
  drop(deviceAddress) {
    const device = this._byDevice.get(toHex(deviceAddress));
    if (!device) return 0;
    const n = device.channels.size;
    this._byDevice.delete(toHex(deviceAddress));
    return n;
  }

  /**
   * Ends subscriptions 30 days after the device's last hello (§10). Devices
   * with no channel left (but with a lastHello record) are dropped too.
   *
   * @param {number} [now] Unix seconds override.
   * @returns {{ expired: number }}
   */
  prune(now = nowSecs()) {
    let expired = 0;
    for (const [deviceHex, device] of this._byDevice) {
      if (now - device.lastHelloSec >= SUBSCRIPTION_EXPIRY_SECS) {
        expired += device.channels.size;
        this._byDevice.delete(deviceHex);
      }
    }
    return { expired };
  }

  /** Serializes to plain records (persistence is a runner concern). */
  exportRecords() {
    return [...this._byDevice.values()].flatMap((device) =>
      [...device.channels.values()].map((sub) => ({
        deviceAddress: new Uint8Array(sub.deviceAddress),
        channelHash: new Uint8Array(sub.channelHash),
        wake: sub.wake,
        added: sub.added,
        lastHelloSec: device.lastHelloSec,
      })),
    );
  }

  /** Replaces the table with the given records. */
  /** @param {Array<{ deviceAddress: Uint8Array, channelHash: Uint8Array, wake: boolean, added?: number, lastHelloSec?: number }>} records */
  importRecords(records) {
    this._byDevice = new Map();
    for (const r of records) {
      const deviceHex = toHex(r.deviceAddress);
      let device = this._byDevice.get(deviceHex);
      if (!device) {
        device = {
          lastHelloSec: r.lastHelloSec ?? nowSecs(),
          channels: new Map(),
        };
        this._byDevice.set(deviceHex, device);
      }
      device.channels.set(toHex(r.channelHash), {
        deviceAddress: new Uint8Array(r.deviceAddress),
        channelHash: new Uint8Array(r.channelHash),
        wake: r.wake,
        added: r.added ?? nowSecs(),
      });
    }
  }
}

/** @returns {number} Unix seconds. */
export function nowSecs() {
  return Date.now() / 1000;
}
