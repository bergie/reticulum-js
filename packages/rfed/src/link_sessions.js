/**
 * @file link_sessions.js
 * @description The node's link-session registry (RFed §3.1, §3.2, §3.4).
 *
 * Every request travels on one link from the device to `rfed.link`. The node
 * takes the caller from nothing but the identity proven on that link (§3.1):
 * no payload names the caller, and every new link starts with none.
 *
 * Per link the node keeps:
 *   - whether its hello has been answered `true` (`no_hello` until then, §3.2),
 *   - which device the link belongs to, once the hello has made it so,
 *   - the pushes still unconfirmed on it (§3.4: an unconfirmed push counts as
 *     not delivered, and a later hello of the same device turns each of them
 *     back into a queue entry, §3.2).
 *
 * A link has one caller, the first identity proven on it, and a later identify on
 * that link changes nothing (§3.1). Until its hello has been answered, a
 * device is refused everything else with `[false, "no_hello"]`, except
 * `/forget` (§3.2).
 *
 * A device's registration at the node lasts while the device holds its link
 * there or has anything registered there (§3.6, §10). The registry answers
 * "does this device hold its link here" for the Channel Fanout (§4.3).
 */

import { toHex } from "@reticulum/core";

/**
 * One device's live link at this node.
 * @typedef {Object} LinkSession
 * @property {Uint8Array} linkId - The link's id (16 bytes).
 * @property {string} linkIdHex - The link's id (hex).
 * @property {import("@reticulum/core").Link} link - The Link object.
 * @property {string|null} deviceAddressHex - The Device Address once hello'd.
 * @property {boolean} helloDone - Whether `/hello` has been answered `true`.
 * @property {Array<{ channelHash: Uint8Array, item: Uint8Array }>} inFlight -
 *   Pushes sent on this link that are not yet confirmed (§3.4).
 */

export class LinkSessions {
  constructor() {
    /** hex(linkId) → LinkSession */
    this.byLinkId = new Map();
    /** hex(device) → the linkId of the device's link here (§3.2). */
    this.deviceLink = new Map();
  }

  /**
   * Registers a link at accept time (before any identify, §3.1).
   *
   * @param {import("@reticulum/core").Link} link
   * @returns {LinkSession}
   */
  register(link) {
    const linkIdHex = toHex(link.linkId);
    const session = /** @type {LinkSession} */ ({
      linkId: new Uint8Array(link.linkId),
      linkIdHex,
      link,
      deviceAddressHex: null,
      helloDone: false,
      inFlight: [],
    });
    this.byLinkId.set(linkIdHex, session);
    return session;
  }

  /** @param {Uint8Array} linkId @returns {LinkSession|undefined} */
  forLink(linkId) {
    return this.byLinkId.get(toHex(linkId));
  }

  /**
   * Whether this device holds its link here (§4.3: push instead of queue).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {LinkSession|undefined}
   */
  liveSessionFor(deviceAddress) {
    const linkIdHex = this.deviceLink.get(toHex(deviceAddress));
    return linkIdHex ? this.byLinkId.get(linkIdHex) : undefined;
  }

  /**
   * A hello makes this link the device's link at this node (§3.2): live
   * deliveries go to it from now on, an earlier link of the same device is
   * closed, and every push still unconfirmed on that earlier link counts as
   * not delivered (§3.2, the answer counts what waits).
   *
   * @param {Uint8Array} linkId
   * @param {Uint8Array} deviceAddress
   * @returns {Array<{ channelHash: Uint8Array, item: Uint8Array }>} The
   *   unconfirmed pushes of the link that was replaced (may be empty).
   */
  claimForDevice(linkId, deviceAddress) {
    const deviceHex = toHex(deviceAddress);
    const newSession = this.byLinkId.get(toHex(linkId));
    if (!newSession) return [];
    const orphans = [];
    const previous = this.deviceLink.get(deviceHex);
    if (previous && previous !== newSession.linkIdHex) {
      const oldSession = this.byLinkId.get(previous);
      if (oldSession) {
        // §3.2: unconfirmed pushes count as not delivered; the caller queues
        // them (no wake for them — the hello's answer counts what waits).
        for (const push of oldSession.inFlight) {
          orphans.push({ channelHash: push.channelHash, item: push.item });
        }
        oldSession.inFlight = [];
        this._teardown(oldSession);
        this.byLinkId.delete(previous);
      }
    }
    newSession.deviceAddressHex = deviceHex;
    newSession.helloDone = true;
    this.deviceLink.set(deviceHex, newSession.linkIdHex);
    return orphans;
  }

  /**
   * Re-hello on the same link (§3.4: a device may keep the link and say
   * hello again). Renews and re-claims without orphaning.
   *
   * @param {Uint8Array} linkId
   * @param {Uint8Array} deviceAddress
   */
  renewForDevice(linkId, deviceAddress) {
    const session = this.byLinkId.get(toHex(linkId));
    if (session) {
      session.deviceAddressHex = toHex(deviceAddress);
      session.helloDone = true;
    }
    const deviceHex = toHex(deviceAddress);
    if (this.deviceLink.get(deviceHex) !== toHex(linkId)) {
      // A new link while an old one existed: claim it (same as hello).
      this.claimForDevice(linkId, deviceAddress);
    }
  }

  /**
   * Records a push as in flight on a link until it is confirmed or refused
   * (§3.4).
   *
   * @param {Uint8Array} linkId
   * @param {Uint8Array} channelHash
   * @param {Uint8Array} item
   */
  trackPush(linkId, channelHash, item) {
    const session = this.byLinkId.get(toHex(linkId));
    if (!session) return;
    session.inFlight.push({
      channelHash: new Uint8Array(channelHash),
      item: new Uint8Array(item),
    });
  }

  /**
   * A confirmed push is done (§3.4).
   *
   * @param {Uint8Array} linkId
   * @param {Uint8Array} channelHash
   * @param {Uint8Array} item
   */
  confirmPush(linkId, channelHash, item) {
    const session = this.byLinkId.get(toHex(linkId));
    if (!session) return;
    const itemHex = toHex(item);
    session.inFlight = session.inFlight.filter(
      (/** @type {{ channelHash: Uint8Array, item: Uint8Array }} */ p) =>
        !(
          toHex(p.channelHash) === toHex(channelHash) &&
          toHex(p.item) === itemHex
        ),
    );
  }

  /**
   * A link closed. If it was the device's link here, the device no longer
   * holds it: a device whose registration has nothing in it ends there
   * (§3.6 and §10, the caller checks its tables).
   *
   * @param {Uint8Array} linkId
   * @returns {string|null} The device hex whose link ended, or null.
   */
  onLinkClosed(linkId) {
    const linkIdHex = toHex(linkId);
    const session = this.byLinkId.get(linkIdHex);
    if (!session) return null;
    this.byLinkId.delete(linkIdHex);
    if (
      session.deviceAddressHex &&
      this.deviceLink.get(session.deviceAddressHex) === linkIdHex
    ) {
      this.deviceLink.delete(session.deviceAddressHex);
      return session.deviceAddressHex;
    }
    return null;
  }

  /**
   * Closes the device's current link (§3.2: an earlier link of the same
   * device is closed at the hello).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {import("@reticulum/core").Link|null}
   */
  /** @param {Uint8Array} deviceAddress @returns {import("@reticulum/core").Link|null} */
  closeDeviceLink(deviceAddress) {
    const linkIdHex = this.deviceLink.get(toHex(deviceAddress));
    if (!linkIdHex) return null;
    const session = this.byLinkId.get(linkIdHex);
    this.deviceLink.delete(toHex(deviceAddress));
    if (session) {
      this.byLinkId.delete(linkIdHex);
      this._teardown(session);
    }
    return session ? session.link : null;
  }

  /**
   * Whether the device has nothing registered and holds no link, so its
   * registration has ended (§3.6).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {boolean}
   */
  holdsLink(deviceAddress) {
    return this.deviceLink.has(toHex(deviceAddress));
  }

  /** @param {LinkSession} session @private */
  _teardown(session) {
    try {
      if (session.link && session.link.status !== 4 /* CLOSED */) {
        session.link.teardown().catch(() => {});
      }
    } catch {
      // best effort
    }
  }
}
