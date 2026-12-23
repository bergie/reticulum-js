/**
 * @file client.js
 * @description The RFed v3 device side (RFed §2, §3, §4, §6, §7.3).
 *
 * A device has one RFed address, `rfed.notify` under its alias, for wakes:
 * "light weight notify for light weight use" (§2). It has no inbox and no
 * other RFed address (§2). Everything it asks of a node, and everything the
 * node sends it while connected, travels on one link to the node's
 * `rfed.link` (§3): the device identifies with Reticulum's link identify,
 * sends `/hello`, and is then served.
 *
 * The stamp cost of a channel post comes from the node's announce (§2, §4.2),
 * as LXMF learns a stamp cost: from the announce. A device refused with
 * `stamp_invalid` asks the network for the node's announce before it stamps
 * another post (§4.2).
 *
 * Phase 1 covers the link, the hello, channels end to end, and Forget me.
 * Later phases add Distros (§5), wakes (§6), backup (§7) and propagation
 * fetches (§8).
 */

import {
  CORE_INSTANCE_TOKEN,
  Destination,
  DestType,
  Identity,
  LinkStatus,
  MsgPack as MicroMsgPack,
  warnIfFragmented,
} from "@reticulum/core";
import {
  unwrapChannelMessage,
  unwrapRawChannelMessage,
  wrapChannelMessage,
  wrapRawChannelMessage,
} from "./blob.js";
import { deliveryHashFor, deriveChannel } from "./channel.js";
import {
  HASH_LENGTH,
  NODE_LINK_NAME,
  PATH_CHANNEL_DELIVERY,
  PATH_CHANNEL_PUBLISH,
  PATH_CHANNEL_PULL,
  PATH_CHANNEL_SUBSCRIBE,
  PATH_CHANNEL_UNSUBSCRIBE,
  PATH_FORGET,
  PATH_HELLO,
  PROTOCOL_VERSION,
  REFUSAL_STAMP_INVALID,
} from "./constants.js";
import { generateChannelStamp } from "./stamp.js";

/** @param {string} hex @returns {Uint8Array} */
function _fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * The decoded hello answer, by position (§3.2).
 * @typedef {Object} HelloAnswer
 * @property {Array<[Uint8Array, boolean]>} channels - The device's channels
 *   here, each with its wake flag.
 * @property {Array<[Uint8Array, boolean]>} distros - Its Distro Addresses
 *   here, each with "the node holds this Distro's announce" (§5.2).
 * @property {Array<[Uint8Array, Uint8Array|null]>} relays - Its relays: wake
 *   address, and the bridge it goes through.
 * @property {Array<[Uint8Array, number]>} waiting - A channel hash or Distro
 *   Address, and how many items are queued for the device.
 * @property {number} lxmfHeld - LXMF messages held for its Device Address.
 * @property {number|null} vipCost - A VIP's own stamp cost of a post
 *   (nil: the announced cost applies).
 */

/**
 * A decoded channel delivery. See the v1 module's `RFedDecodedMessage`. The
 * RTID codec is client-side framing and survives (posts are opaque `bin` to
 * the node, §4.2).
 *
 * @typedef {Object} RFedDecodedMessage
 * @property {"lxmf"|"raw"} kind
 * @property {Uint8Array} channelHash
 * @property {string} channelName
 * @property {import("@reticulum/core").Identity} senderIdentity
 * @property {Uint8Array} senderPub
 * @property {import("@reticulum/lxmf").LXMessage} [message]
 * @property {Uint8Array} [sourceHash]
 * @property {boolean} [signatureValid]
 * @property {Uint8Array} [payload]
 */

/**
 * A derived channel entry, which {@link RFedClient#_channel} caches per name.
 * @typedef {Object} ChannelEntry
 * @property {import("@reticulum/core").Identity} identity - The channel's
 *   derived Identity (holds the EC key to the channel).
 * @property {Uint8Array} channelHash - 16-byte channel identity hash.
 * @property {Uint8Array} deliveryHash - The channel's `lxmf.delivery` hash.
 */

/**
 * The RFed v3 device client.
 */
export class RFedClient {
  /**
   * @param {Object} opts
   * @param {import("@reticulum/core").Identity} opts.identity - The device's
   *   own identity, and its `lxmf.delivery` hash is the Device Address (§1).
   * @param {any} opts.rns - The Reticulum instance.
   * @param {Object} [opts.config]
   */
  constructor({ identity, rns }) {
    this.identity = identity;
    this.rns = rns;
    warnIfFragmented("RFedClient", CORE_INSTANCE_TOKEN, rns.coreInstanceToken);

    /** Cached channel derivations: channel name → derivation entry. */
    this.channels = new Map();
    /** Channels subscribed as raw (non-LXMF), decoded via unwrapRaw. */
    this.rawChannels = new Set();
    /** The node's announce app_data, once heard: `[name, cost, 3, backup]`. */
    this.nodeAppData = null;
    /**
     * Callback for each decoded delivery (pushed on the link, §3.4).
     * @type {((decoded: RFedDecodedMessage) => void)|null}
     */
    this.onMessage = null;

    /** @type {import("@reticulum/core").Link|null} The held link (§3.4). */
    this.link = null;
    /** Whether a hello has been answered `true` on this link (§3.2). */
    this.helloDone = false;
    /** The node hash this client is connected to. */
    this.nodeHash = null;
    /** @type {import("@reticulum/core").Destination|null} */
    this._outDest = null;
    /** @type {(() => void)|null} The announce listener detach. */
    this._announceDetach = null;
  }

  /**
   * Resolves (and caches) a channel's derived identity and hashes.
   * @param {string} name
   * @returns {Promise<ChannelEntry>} The derived entry (a `name` field is
   *   added by {@link _channelByHash} on the copy it returns).
   * @private
   */
  async _channel(name) {
    const cached = this.channels.get(name);
    if (cached) return cached;
    const { identity, channelHash } = await deriveChannel(name);
    const entry = {
      identity,
      channelHash,
      deliveryHash: await deliveryHashFor(identity),
    };
    this.channels.set(name, entry);
    return entry;
  }

  /** @param {Uint8Array} channelHash @private */
  _channelByHash(channelHash) {
    for (const [name, entry] of this.channels) {
      if (entry.channelHash.length === channelHash.length) {
        let eq = true;
        for (let i = 0; i < channelHash.length; i++) {
          if (entry.channelHash[i] !== channelHash[i]) {
            eq = false;
            break;
          }
        }
        if (eq) return { ...entry, name };
      }
    }
    return null;
  }

  /**
   * Watches the node's `rfed.link` announce for its app_data, which carries
   * the cost of a post (§2, §4.2) and whether the node takes backup registrations.
   *
   * @param {Uint8Array} nodeHash
   * @private
   */
  _watchNodeAnnounce(nodeHash) {
    this._announceDetach?.();
    this.nodeAppData = null;
    const target = toHexLocal(nodeHash);
    /** @param {Uint8Array|undefined} [appData] @returns {boolean} */
    const applyAppData = (appData) => {
      if (!appData) return false;
      try {
        const decoded = MicroMsgPack.decode(appData);
        if (Array.isArray(decoded) && decoded[2] === PROTOCOL_VERSION) {
          this.nodeAppData = decoded;
          return true;
        }
      } catch {
        // Not a v3 announce: a node of this standard uses only nodes that
        // announce 3 (§11.1).
      }
      return false;
    };
    // The announce the client is connecting to may already be in the cache.
    this.rns.transport
      .recallAnnounceAppData?.(nodeHash)
      .then((/** @type {Uint8Array|null} */ appData) =>
        applyAppData(appData ?? undefined),
      )
      .catch(() => {});
    const listener = (/** @type {any} */ detail) => {
      if (toHexLocal(detail.destinationHash) !== target) return;
      applyAppData(detail.appData);
    };
    this._announceDetach = this.rns.transport.onAnnounce(
      "rfed",
      "link",
      listener,
    );
  }

  /**
   * The node's announced stamp cost (§2, §4.2), or `null` when not yet heard
   * or the node asks none.
   *
   * @returns {number|null}
   */
  stampCost() {
    if (!this.nodeAppData) return null;
    const cost = this.nodeAppData[1];
    return typeof cost === "number" ? cost : null;
  }

  /** Whether the node takes backup registrations (§2, §7.1). */
  nodeBackup() {
    return this.nodeAppData ? this.nodeAppData[3] === true : null;
  }

  /**
   * Opens the link to the node's `rfed.link` (§3.1): LINKREQUEST, proof,
   * identify. Registers the delivery handlers the node's pushes arrive on
   * (§3.3). Does not send the hello. Call {@link hello}.
   *
   * @param {Uint8Array} nodeHash - The node's `rfed.link` destination hash.
   * @returns {Promise<void>}
   */
  async connect(nodeHash) {
    if (this.link && this.link.status === LinkStatus.ACTIVE) return;
    this.nodeHash = nodeHash;
    this._watchNodeAnnounce(nodeHash);
    // A device connects after hearing the announce; when the announce is in
    // flight, wait for it (the real Transport's recall-or-solicit).
    const identity =
      (await this.rns.transport.recallOrSolicitIdentity?.(nodeHash)) ??
      (await this.rns.transport.recallIdentity(nodeHash));
    if (!identity) {
      throw new Error(
        `rfed node identity unknown for ${toHexLocal(nodeHash)}; wait for its announce`,
      );
    }
    const dest = await Destination.OUT(
      NODE_LINK_NAME,
      DestType.SINGLE,
      identity,
      this.rns,
    );
    this._outDest = dest;
    // The node's pushes (/channel/delivery, later /lxmf/delivery) arrive on
    // this link and dispatch against this destination's handlers (§3.3).
    await dest.registerRequestHandler(PATH_CHANNEL_DELIVERY, {
      responseGenerator: async (_path, data) => this._handleDeliveryPush(data),
    });
    const link = await dest.createLink();
    // §3.1: the device identifies with Reticulum's link identify, using the
    // identity its Device Address is made from.
    await link.identify(this.identity);
    link.addEventListener("close", () => {
      this.link = null;
      this.helloDone = false;
    });
    this.link = link;
  }

  /**
   * Sends the hello (§3.2) and decodes the answer. The device sends nothing
   * else until the hello is answered.
   *
   * @param {Object} [opts]
   * @param {boolean} [opts.active] - `true` asks the node to serve the
   *   device, or `false` to keep its registration silent (the backup
   *   registration, §7.1).
   * @param {number|null} [opts.since] - Seconds, given with the hello that
   *   activates a backup registration (§7.3), and `nil` at any other time.
   * @returns {Promise<HelloAnswer>}
   */
  async hello({ active = true, since = null } = {}) {
    if (!this.link) throw new Error("connect() first");
    const answer = await this.link.request(PATH_HELLO, [active, since]);
    const decoded = this._decodeHello(answer);
    this.helloDone = true;
    return decoded;
  }

  /**
   * @param {any} answer
   * @returns {HelloAnswer}
   * @private
   */
  _decodeHello(answer) {
    if (!Array.isArray(answer) || answer.length !== 7 || answer[0] !== true) {
      const reason = Array.isArray(answer) ? answer[1] : String(answer);
      throw new Error(`hello refused: ${reason}`);
    }
    return {
      channels: answer[1] ?? [],
      distros: answer[2] ?? [],
      relays: answer[3] ?? [],
      waiting: answer[4] ?? [],
      lxmfHeld: answer[5] ?? 0,
      vipCost: answer[6] ?? null,
    };
  }

  /**
   * `/channel/subscribe` (§4.1): makes this device a subscriber of the
   * channel at the node, or changes its wake flag.
   *
   * @param {string} channelName
   * @param {boolean} [wake] - Wake me for a post I could not be given live
   *   (§6.1). Only for devices with relays registered (§6.1).
   * @returns {Promise<boolean>}
   */
  async subscribe(channelName, wake = false) {
    const { channelHash } = await this._channel(channelName);
    if (!this.link) throw new Error("connect() first");
    const answer = await this.link.request(PATH_CHANNEL_SUBSCRIBE, [
      channelHash,
      wake,
    ]);
    if (!Array.isArray(answer) || answer[0] !== true) {
      throw new Error(`subscribe refused: ${answer?.[1] ?? String(answer)}`);
    }
    return true;
  }

  /**
   * `/channel/unsubscribe` (§4.1).
   *
   * @param {string} channelName
   * @returns {Promise<boolean>}
   */
  async unsubscribe(channelName) {
    if (!this.link) throw new Error("connect() first");
    const { channelHash } = await this._channel(channelName);
    const answer = await this.link.request(
      PATH_CHANNEL_UNSUBSCRIBE,
      channelHash,
    );
    if (!Array.isArray(answer) || answer[0] !== true) {
      throw new Error(`unsubscribe refused: ${answer?.[1] ?? String(answer)}`);
    }
    this.rawChannels.delete(channelName);
    return true;
  }

  /**
   * Marks a channel raw (non-LXMF): incoming deliveries decode via the raw
   * path (the wire protocol is identical, and posts are opaque to the node).
   *
   * @param {string} channelName
   * @returns {Promise<boolean>}
   */
  async subscribeRaw(channelName, wake = false) {
    const ok = await this.subscribe(channelName, wake);
    if (ok) this.rawChannels.add(channelName);
    return ok;
  }

  /**
   * `/channel/publish` (§4.2): posts to a channel over the link.
   *
   * The device takes `cost` from the newest announce of the node it has heard
   * (§4.2), and stamps at it when the announced cost less its flexibility is
   * above 0. A missing stamp is worth 0 (§4.2).
   *
   * @param {string} channelName
   * @param {import("@reticulum/lxmf").LXMessage} lxmMessage - The LXMF
   *   message to wrap (the RTID codec is client-side framing, unchanged).
   * @param {Object} [opts]
   * @param {Uint8Array|null} [opts.stamp] - A prepared stamp, generated from
   *   the announced cost when omitted and needed.
   * @returns {Promise<boolean>}
   */
  async publish(channelName, lxmMessage, opts = {}) {
    const channel = await this._channel(channelName);
    const senderDeliveryHash = await deliveryHashFor(this.identity);
    // The RTID codec is client-side framing; the post is the EC-encrypted
    // content alone (posts are opaque `bin` to the node, §4.2).
    const { innerBlob } = await wrapChannelMessage({
      channelIdentity: channel.identity,
      senderIdentity: this.identity,
      senderLxmDeliveryHash: senderDeliveryHash,
      lxmMessage,
    });
    return this._publishPost(channel, innerBlob, opts);
  }

  /**
   * Publishes raw (non-LXMF) bytes to a channel. The RTID prelude carries
   * the sender key, and there is no LXMF envelope (§11.1.1 in dacar's terms).
   *
   * @param {string} channelName
   * @param {Uint8Array} payload - Raw application payload.
   * @param {Object} [opts]
   * @param {Uint8Array|null} [opts.stamp]
   * @returns {Promise<boolean>}
   */
  async publishRaw(channelName, payload, opts = {}) {
    if (!this.link) throw new Error("connect() and hello() first");
    const channel = await this._channel(channelName);
    const { innerBlob } = await wrapRawChannelMessage({
      channelIdentity: channel.identity,
      senderIdentity: this.identity,
      payload,
    });
    return this._publishPost(channel, innerBlob, opts);
  }

  /**
   * Sends one already-framed post with its stamp (§4.2): the post is the
   * content, and the stamp is made and checked with LXMF's own stamper over
   * `channel (16) followed by post`.
   *
   * @param {{ channelHash: Uint8Array }} channel
   * @param {Uint8Array} post
   * @param {Object} [opts]
   * @param {Uint8Array|null} [opts.stamp]
   * @returns {Promise<boolean>}
   * @private
   */
  async _publishPost(channel, post, opts = {}) {
    if (!this.link || !this.helloDone) throw new Error("hello() first");
    let stamp = opts.stamp;
    if (stamp === undefined) {
      // Auto-stamp: the device stamps at the announced cost (§4.2).
      const cost = this.stampCost();
      if (cost !== null && cost > 0) {
        stamp = (
          await generateChannelStamp(channel.channelHash, post, cost)
        )[0];
      } else {
        stamp = null;
      }
    }
    const answer = await this.link.request(PATH_CHANNEL_PUBLISH, [
      channel.channelHash,
      post,
      stamp,
    ]);
    if (!Array.isArray(answer) || answer[0] !== true) {
      const reason = answer?.[1] ?? String(answer);
      if (reason === REFUSAL_STAMP_INVALID) {
        // The cost may have changed: ask the network for the announce
        // (§4.2). The next stamp is made from the newer cost.
        await this.rns.transport.requestPath?.(this.nodeHash);
      }
      throw new Error(`publish refused: ${reason}`);
    }
    return true;
  }

  /**
   * `/channel/pull` (§4.4, §3.5): one page of this device's queued posts for
   * a channel. Repeat while `more` is true.
   *
   * @param {string} channelName
   * @returns {Promise<{ posts: Uint8Array[], more: boolean }>}
   */
  async pull(channelName) {
    if (!this.link || !this.helloDone) throw new Error("hello() first");
    const { channelHash } = await this._channel(channelName);
    const answer = await this.link.request(PATH_CHANNEL_PULL, channelHash);
    if (!Array.isArray(answer) || answer[0] !== true) {
      throw new Error(`pull refused: ${answer?.[1] ?? String(answer)}`);
    }
    return { posts: answer[1] ?? [], more: answer[2] === true };
  }

  /**
   * Pulls and decodes every queued post of a channel, until the queue is
   * empty.
   *
   * @param {string} channelName
   * @returns {Promise<number>} Posts decoded.
   */
  async pullAll(channelName) {
    let total = 0;
    for (;;) {
      const page = await this.pull(channelName);
      for (const post of page.posts) {
        await this._decodePost(channelName, post);
        total++;
      }
      if (!page.more) break;
    }
    return total;
  }

  /**
   * `/forget` (§3.6): ends everything this device has registered at the
   * node, at once. Nothing that waits is deleted.
   *
   * @returns {Promise<boolean>}
   */
  async forget() {
    if (!this.link) throw new Error("connect() first");
    const answer = await this.link.request(PATH_FORGET, null);
    this.helloDone = false;
    if (!Array.isArray(answer) || answer[0] !== true) {
      throw new Error(`forget refused: ${answer?.[1] ?? String(answer)}`);
    }
    return true;
  }

  /**
   * A push the node sent on the held link (§3.4, §3.3). The device's `[true]`
   * is the proof of delivery.
   *
   * @param {any} data - `[bin(16) channel, bin post]`
   * @returns {Promise<any>}
   * @private
   */
  async _handleDeliveryPush(data) {
    if (!Array.isArray(data) || data.length !== 2) {
      return [false, "invalid"];
    }
    const [channelHash, post] = data;
    if (
      !(channelHash instanceof Uint8Array) ||
      channelHash.length !== HASH_LENGTH ||
      !(post instanceof Uint8Array)
    ) {
      return [false, "invalid"];
    }
    try {
      const channel = this._channelByHash(channelHash);
      if (!channel) {
        // A channel we are not subscribed to (an entry left from a
        // subscription that ended, §3.2). Keep nothing.
        return [false, "failed"];
      }
      await this._decodePost(channel.name, post);
      return [true];
    } catch {
      return [false, "failed"];
    }
  }

  /**
   * Decodes one post with the channel's codec and hands it to `onMessage`.
   *
   * @param {string} channelName
   * @param {Uint8Array} post
   * @private
   */
  async _decodePost(channelName, post) {
    const channel = this.channels.get(channelName);
    if (!channel) return;
    const channelHash = channel.channelHash;
    if (this.rawChannels.has(channelName)) {
      const decoded = await unwrapRawChannelMessage({
        innerBlob: post,
        channelIdentity: channel.identity,
      });
      this.onMessage?.({
        kind: "raw",
        payload: decoded.payload,
        senderPub: decoded.senderPub,
        senderIdentity: decoded.senderIdentity,
        channelHash,
        channelName,
      });
      return;
    }
    const decoded = await unwrapChannelMessage({
      innerBlob: post,
      channelIdentity: channel.identity,
      channelDeliveryHash: channel.deliveryHash,
      rns: this.rns,
    });
    this.onMessage?.({
      kind: "lxmf",
      ...decoded,
      channelHash,
      channelName,
    });
  }

  /** Closes the link. A device whose registration has nothing in it ends at the node (§3.6, §10). */
  async close() {
    this._announceDetach?.();
    this._announceDetach = null;
    this.helloDone = false;
    if (this.link) {
      await this.link.teardown().catch(() => {});
      this.link = null;
      this.helloDone = false;
    }
  }
}

/** Local hex helper (core's toHex, kept in one place here).
 * @param {Uint8Array} bytes @returns {string} */
function toHexLocal(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
