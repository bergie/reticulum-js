/**
 * @file node.js
 * @description The RFed v3 node (RFed §2, §3, §4, §10).
 *
 * A node of the standard has one RFed address, `rfed.link`, for links:
 * "heavy link for heavy use" (§2). Everything a device asks of it, and
 * everything it sends a device that is connected, travels on that link
 * (§3). A link's caller is the identity Reticulum's link identify proves
 * (§3.1), and the link's Device Address is the caller's `lxmf.delivery` hash.
 *
 * Phase 1 of the port covers §2, §3 and §4: the link and its hello (§3.1,
 * §3.2), the request gating (§3.3), live delivery and its proof (§3.4),
 * pulling what is queued (§3.5), Forget me (§3.6), and channels end to end
 * (§4): subscribe, publish with a stamp made and kept under the derived id,
 * the Channel Fanout, and pulling. Later phases add Distros (§5), wakes
 * (§6), backup (§7), the LXMF propagation node (§8), node peer sync (§9)
 * and the transition (§11). Where a later phase's rule is already visible
 * here (the wake flag on a subscription, is_distro refusals, silent
 * registrations) the node refuses or leaves the work off in the way that
 * phase will fill in.
 */

import {
  Allow,
  CORE_INSTANCE_TOKEN,
  Destination,
  DestType,
  LogLevel,
  log,
  MsgPack as MicroMsgPack,
  Resource,
  warnIfFragmented,
} from "@reticulum/core";
import { setStamper } from "@reticulum/core/src/utils/stamper.js";
import { deliveryHashFor } from "./channel.js";
import {
  DEFAULT_PULL_BATCH_LIMIT,
  DEFAULT_QUEUE_LIMIT,
  DEFAULT_STAMP_COST,
  DEFAULT_STAMP_FLEXIBILITY,
  DEFAULT_STORAGE_LIMIT_BYTES,
  HASH_LENGTH,
  NODE_LINK_NAME,
  PATH_CHANNEL_DELIVERY,
  PATH_CHANNEL_PUBLISH,
  PATH_CHANNEL_PULL,
  PATH_CHANNEL_SUBSCRIBE,
  PATH_CHANNEL_UNSUBSCRIBE,
  PATH_FORGET,
  PATH_HELLO,
  POST_MAX_BYTES,
  PROTOCOL_VERSION,
  PULL_PAGE_BYTES,
  REFUSAL_FAILED,
  REFUSAL_INVALID,
  REFUSAL_IS_DISTRO,
  REFUSAL_NO_BACKUP,
  REFUSAL_NO_HELLO,
  REFUSAL_NO_IDENTITY,
  REFUSAL_NOT_ALLOWED,
  REFUSAL_STAMP_INVALID,
  REFUSAL_TOO_LARGE,
  STAMP_SIZE,
} from "./constants.js";
import { DeferredQueue } from "./deferred_queue.js";
import { ItemStore } from "./item_store.js";
import { LinkSessions } from "./link_sessions.js";
import { channelStampValue } from "./stamp.js";
import { SubscriptionTable } from "./subscription.js";

/** @typedef {import("./constants.js").TierPolicy} TierPolicy */
/** @typedef {import("./link_sessions.js").LinkSession} LinkSession */

/** Per-request refusal answer: `[false, reason]` (§3.3). */
/** @param {string} reason @returns {[boolean, string]} */
const refusal = (reason) => [false, reason];
/** Acceptance answer: `[true]`. */
const accept = () => [true];

/**
 * @typedef {Object} RFedNodeOptions
 * @property {import("@reticulum/core").Identity} identity - The node's
 *   identity, and `rfed.link` is under it (§2).
 * @property {any} rns - The Reticulum instance.
 * @property {Object} [config]
 * @property {string} [config.name] - The display name in the announce (§10,
 *   default "rfed").
 * @property {boolean} [config.announceAtStart] - Announce at start (§10,
 *   default yes).
 * @property {number} [config.announceIntervalMinutes] - Announce cadence in
 *   minutes (§10: 360, that is, every 6 hours).
 * @property {boolean} [config.backup] - Whether the node takes backup
 *   registrations (§10. The default is no in Phase 1, so a silent hello is refused
 *   `no_backup` until §7 lands).
 * @property {import("@reticulum/core/src/utils/stamper.js").StamperEngine} [config.stampEngine]
 *   Optional proof-of-work stamp engine to install process-wide (work doc
 *   #45), replacing the WebCrypto default for every stamp operation. A busy
 *   node wants the fast engine its platform ships (for example `nodeStamper`).
 * @property {number} [config.stampCost] - The default tier's cost of a post
 *   (§10: 0 asks no stamp until the operator sets one).
 * @property {number} [config.stampFlexibility] - The default tier's downward
 *   cost tolerance (§10: 3).
 * @property {number} [config.deferredQueueLimit] - The default tier's queue
 *   entries (§10: 256).
 * @property {number} [config.deferredPullBatchLimit] - Pull-page item cap
 *   (§10: 25).
 * @property {number} [config.globalDeferredLimit] - Whole-queue cap (§10:
 *   4096).
 * @property {number} [config.storageLimitBytes] - Storage for posts, counted
 *   by the items' own bytes (§10 `limit_mb`, megabyte = 1,000,000).
 * @property {(deviceAddress: Uint8Array) => TierPolicy} [config.policyFor]
 *   Per-device tier policy lookup (§10). A runner overrides this to drive
 *   VIP tiers from config, and the default gives the default tier to everyone.
 * @property {{ itemStore?: ItemStore, subscriptions?: SubscriptionTable, deferred?: DeferredQueue }} [stores]
 *   Pre-built stores to adopt instead of fresh in-memory ones. A runner
 *   passes stores loaded from disk so state survives restarts, and the node then
 *   owns and mutates them.
 */

/**
 * A node of the RFed standard (version 3).
 *
 * After {@link start}, the node answers device requests on `rfed.link`,
 * stores posts, and fans them out to the devices subscribed, live over a
 * held link and otherwise into the queue (§4.3). Call {@link stop} to detach.
 */
export class RFedNode {
  /**
   * @param {RFedNodeOptions} opts
   */
  constructor({ identity, rns, config = {}, stores = {} }) {
    if (config.stampEngine) setStamper(config.stampEngine);
    this.identity = identity;
    this.rns = rns;
    warnIfFragmented("RFedNode", CORE_INSTANCE_TOKEN, rns.coreInstanceToken);

    this.name = config.name ?? "rfed";
    this.announceAtStart = config.announceAtStart ?? true;
    this.announceIntervalSecs = (config.announceIntervalMinutes ?? 360) * 60;
    /** §2: whether the node takes backup registrations. Phase 1: no. */
    this.backup = config.backup ?? false;

    /** @type {number} The cost the node announces (§2, the default tier's). */
    this.stampCost = config.stampCost ?? DEFAULT_STAMP_COST;
    /** @type {number} */
    this.stampFlexibility =
      config.stampFlexibility ?? DEFAULT_STAMP_FLEXIBILITY;
    /** @type {number} */
    this.deferredQueueLimit = config.deferredQueueLimit ?? DEFAULT_QUEUE_LIMIT;
    /** @type {number} */
    this.deferredPullBatchLimit =
      config.deferredPullBatchLimit ?? DEFAULT_PULL_BATCH_LIMIT;
    /** @type {number} */
    this.storageLimitBytes =
      config.storageLimitBytes ?? DEFAULT_STORAGE_LIMIT_BYTES;

    /**
     * Per-device tier policy (§10). The default tier's policy is built from
     * this node's own settings (its `stamp_cost` is the cost it announces,
     * §10), and a runner overrides this for the VIP tier.
     *
     * @type {(deviceAddress: Uint8Array) => TierPolicy}
     */
    this.policyFor =
      config.policyFor ??
      (() => ({
        stampCost: this.stampCost,
        stampFlexibility: this.stampFlexibility,
        deferredQueueLimit: this.deferredQueueLimit,
        deferredPullBatchLimit: this.deferredPullBatchLimit,
        allowSubscription: true,
        allowNotifyRegistration: true,
      }));

    /** @type {ItemStore} */
    this.itemStore =
      stores.itemStore ??
      new ItemStore({ storageLimitBytes: this.storageLimitBytes });
    /** @type {SubscriptionTable} */
    this.subscriptions = stores.subscriptions ?? new SubscriptionTable();
    /** @type {DeferredQueue} */
    this.deferred = stores.deferred ?? new DeferredQueue();

    /** @type {LinkSessions} The link sessions (§3.1, §3.2). */
    this.sessions = new LinkSessions();

    /** @type {import("@reticulum/core").Destination|null} */
    this._linkDest = null;
    /** @type {Set<(link: any) => void>} Extra link listeners for tests. */
    this._linkListeners = new Set();
    /** @type {ReturnType<typeof setInterval>|null} */
    this._announceTimer = null;
    /** @type {boolean} */
    this._started = false;
  }

  /** The `rfed.link` destination hash. */
  get nodeHash() {
    return this._linkDest?.destinationHash ?? null;
  }

  /**
   * Brings up `rfed.link`, registers the request handlers, accepts links,
   * and announces (§2: at start, then every 6 hours).
   */
  async start() {
    if (this._started) return;
    this._linkDest = await Destination.IN(
      NODE_LINK_NAME,
      DestType.SINGLE,
      this.identity,
      this.rns,
    );
    await this._linkDest.registerRequestHandler(PATH_HELLO, {
      allow: Allow.ALL,
      responseGenerator: (_path, data, requestId, caller, _requestTime, link) =>
        this._handleRequest(PATH_HELLO, data, requestId, caller, link),
    });
    await this._linkDest.registerRequestHandler(PATH_CHANNEL_SUBSCRIBE, {
      allow: Allow.ALL,
      responseGenerator: (_path, data, requestId, caller, _requestTime, link) =>
        this._handleRequest(
          PATH_CHANNEL_SUBSCRIBE,
          data,
          requestId,
          caller,
          link,
        ),
    });
    await this._linkDest.registerRequestHandler(PATH_CHANNEL_UNSUBSCRIBE, {
      allow: Allow.ALL,
      responseGenerator: (_path, data, requestId, caller, _requestTime, link) =>
        this._handleRequest(
          PATH_CHANNEL_UNSUBSCRIBE,
          data,
          requestId,
          caller,
          link,
        ),
    });
    await this._linkDest.registerRequestHandler(PATH_CHANNEL_PUBLISH, {
      allow: Allow.ALL,
      responseGenerator: (_path, data, requestId, caller, _requestTime, link) =>
        this._handleRequest(
          PATH_CHANNEL_PUBLISH,
          data,
          requestId,
          caller,
          link,
        ),
    });
    await this._linkDest.registerRequestHandler(PATH_CHANNEL_PULL, {
      allow: Allow.ALL,
      responseGenerator: (_path, data, requestId, caller, _requestTime, link) =>
        this._handleRequest(PATH_CHANNEL_PULL, data, requestId, caller, link),
    });
    await this._linkDest.registerRequestHandler(PATH_FORGET, {
      allow: Allow.ALL,
      responseGenerator: (_path, data, requestId, caller, _requestTime, link) =>
        this._handleRequest(PATH_FORGET, data, requestId, caller, link),
    });

    this._linkDest.addEventListener(
      "link_request",
      async (/** @type {any} */ e) => {
        try {
          const link = await /** @type {any} */ (this._linkDest).acceptLink(
            e.detail.packet,
            e.detail.receivingInterface ?? null,
          );
          if (!link) return; // malformed request, already dropped
          this._onLinkAccepted(link);
        } catch (err) {
          log(
            "RFedNode",
            `link accept failed: ${String(err).slice(0, 160)}`,
            LogLevel.WARNING,
          );
        }
      },
    );
    this.rns.transport.bindLocalDestination(this._linkDest);

    this._started = true;
    if (this.announceAtStart) await this.announce();
    this._armAnnounceTimer();
  }

  /** Detaches the announce timer and unbinds the destination. */
  stop() {
    if (!this._started) return;
    if (this._announceTimer) {
      clearInterval(this._announceTimer);
      this._announceTimer = null;
    }
    this._started = false;
  }

  /**
   * Announces `rfed.link` with the app_data of §2:
   * `[bin name, uint|nil cost, uint version, bool backup]`.
   */
  async announce() {
    if (!this._linkDest) return;
    this._linkDest.appData = MicroMsgPack.encode([
      new TextEncoder().encode(this.name),
      this.stampCost > 0 ? this.stampCost : null,
      PROTOCOL_VERSION,
      this.backup,
    ]);
    await this._linkDest.announce();
  }

  /** @private */
  _armAnnounceTimer() {
    if (this._announceTimer) clearInterval(this._announceTimer);
    this._announceTimer = setInterval(() => {
      this.announce().catch(() => {});
    }, this.announceIntervalSecs * 1000);
    // A timer holds the event loop only for a runner that wants it.
    /** @type {any} */ (this._announceTimer)?.unref?.();
  }

  /**
   * A link was accepted: register its session (§3.1, since the caller is not known
   * until its identify is proven) and clean up when it closes.
   *
   * @param {import("@reticulum/core").Link} link
   * @private
   */
  _onLinkAccepted(link) {
    this.sessions.register(link);
    link.addEventListener("close", () => {
      const deviceHex = this.sessions.onLinkClosed(link.linkId);
      if (deviceHex) {
        // §3.6: with nothing registered, the registration ends when the link
        // closes. Registered devices keep their state.
        const device = fromHex(deviceHex);
        if (
          this.subscriptions.lastHello(device) !== undefined &&
          this.subscriptions.channelsFor(device).length === 0
        ) {
          this.subscriptions.drop(device);
        }
      }
    });
    for (const listener of this._linkListeners) listener(link);
  }

  /** Observes accepted links (tests and runners hook here). */
  /** @param {(link: any) => void} listener */
  onLink(listener) {
    this._linkListeners.add(listener);
    return () => this._linkListeners.delete(listener);
  }

  /**
   * The shared device-request gate (§3.1 to §3.3): no caller proven →
   * `no_identity` at once, and a missing hello answers `no_hello`, except `/forget`.
   *
   * @param {string} path
   * @param {any} data
   * @param {Uint8Array} requestId
   * @param {import("@reticulum/core").Identity|null} caller
   * @param {import("@reticulum/core").Link|null} link
   * @returns {Promise<any>}
   * @private
   */
  async _handleRequest(path, data, requestId, caller, link) {
    if (!caller) return refusal(REFUSAL_NO_IDENTITY);
    const session = link ? this.sessions.forLink(link.linkId) : undefined;
    if (!session) return refusal(REFUSAL_NO_IDENTITY);
    if (path !== PATH_HELLO && path !== PATH_FORGET && !session.helloDone) {
      return refusal(REFUSAL_NO_HELLO);
    }
    try {
      switch (path) {
        case PATH_HELLO:
          return await this._handleHello(data, session, caller);
        case PATH_CHANNEL_SUBSCRIBE:
          return await this._handleChannelSubscribe(data, session, caller);
        case PATH_CHANNEL_UNSUBSCRIBE:
          return await this._handleChannelUnsubscribe(data, session, caller);
        case PATH_CHANNEL_PUBLISH:
          return await this._handleChannelPublish(data, session, caller);
        case PATH_CHANNEL_PULL:
          return await this._handleChannelPull(
            data,
            requestId,
            session,
            caller,
          );
        case PATH_FORGET:
          return await this._handleForget(session, caller);
        default:
          return refusal(REFUSAL_INVALID);
      }
    } catch (err) {
      // An error of the node's own (§3.3 `failed`).
      log(
        "RFedNode",
        `${path} handler error: ${/** @type {Error} */ (err)?.stack ?? String(err)}`,
        LogLevel.ERROR,
      );
      return refusal(REFUSAL_FAILED);
    }
  }

  /**
   * The Device Address of a caller: the `lxmf.delivery` destination hash of
   * the identity proven on its link (§1).
   *
   * @param {import("@reticulum/core").Identity} caller
   * @returns {Promise<Uint8Array>} 16 bytes.
   * @private
   */
  async _deviceAddress(caller) {
    return deliveryHashFor(caller);
  }

  /**
   * `/hello` (§3.2): records active/silent, makes this link the device's
   * link, renews everything, queues what `since` covers (§7.2, Phase 4),
   * and answers.
   *
   * @param {any} data
   * @param {LinkSession} session
   * @param {import("@reticulum/core").Identity} caller
   * @returns {Promise<any>}
   * @private
   */
  async _handleHello(data, session, caller) {
    if (
      !Array.isArray(data) ||
      data.length !== 2 ||
      typeof data[0] !== "boolean"
    ) {
      return refusal(REFUSAL_INVALID);
    }
    const active = data[0];
    if (!active) {
      // The backup registration (§7.1). A node that takes none refuses the
      // silent hello with `no_backup`; a refused hello changes nothing (§7.1).
      return refusal(REFUSAL_NO_BACKUP);
    }
    const deviceAddress = await this._deviceAddress(caller);
    // §3.2 rule 2: make this link the device's link. Pushes still unconfirmed
    // on the earlier link count as not delivered; the device is not woken for
    // them — this answer counts what waits.
    const orphans = this.sessions.claimForDevice(session.linkId, deviceAddress);
    const policy = this.policyFor(deviceAddress);
    for (const orphan of orphans) {
      this.deferred.enqueue(
        deviceAddress,
        orphan.channelHash,
        orphan.item,
        policy.deferredQueueLimit,
      );
    }
    // §3.2 rule 3: renew everything the device has registered here (§10).
    this.subscriptions.renew(deviceAddress);
    // §3.2 rule 4: queue what arrived in `since` — the backup hand-over
    // (§7.2). Phase 4.
    return this._helloAnswer(deviceAddress);
  }

  /**
   * The hello answer, by position (§3.2).
   *
   * @param {Uint8Array} deviceAddress
   * @returns {Promise<any>}
   * @private
   */
  async _helloAnswer(deviceAddress) {
    const waiting = this.deferred.countsFor(deviceAddress);
    return [
      true,
      this.subscriptions.channelsFor(deviceAddress), // 1: channels + wake flag
      [], // 2: Distros here (Phase 2)
      [], // 3: relays (Phase 3)
      waiting, // 4: waiting: channel hash, and how many
      0, // 5: LXMF messages held for the Device Address (Phase 2)
      null, // 6: a VIP's own stamp cost (§10 — Phase 4)
    ];
  }

  /**
   * `/channel/subscribe` (§4.1): makes the caller a subscriber of the
   * channel at this node, or changes its wake flag.
   *
   * @param {any} data - `[bin(16) channel, bool wake]`
   * @param {LinkSession} session
   * @param {import("@reticulum/core").Identity} caller
   * @returns {Promise<any>}
   * @private
   */
  /** @param {any} data @param {LinkSession} _session @param {import("@reticulum/core").Identity} caller */
  async _handleChannelSubscribe(data, _session, caller) {
    if (
      !Array.isArray(data) ||
      data.length !== 2 ||
      typeof data[1] !== "boolean"
    ) {
      return refusal(REFUSAL_INVALID);
    }
    const channelHash = data[0];
    if (
      !(channelHash instanceof Uint8Array) ||
      channelHash.length !== HASH_LENGTH
    ) {
      return refusal(REFUSAL_INVALID);
    }
    // is_distro: a Distro Address registered at the node cannot be
    // subscribed to (§4.1, §5). Phase 2: no Distros yet.
    void REFUSAL_IS_DISTRO;
    const deviceAddress = await this._deviceAddress(caller);
    const policy = this.policyFor(deviceAddress);
    if (!policy.allowSubscription) return refusal(REFUSAL_NOT_ALLOWED);
    this.subscriptions.subscribe(deviceAddress, channelHash, data[1]);
    return accept();
  }

  /**
   * `/channel/unsubscribe` (§4.1). Answers `[true]` also when there was
   * nothing to end.
   *
   * @private
   */
  /** @param {any} data @param {LinkSession} _session @param {import("@reticulum/core").Identity} caller */
  async _handleChannelUnsubscribe(data, _session, caller) {
    if (!(data instanceof Uint8Array) || data.length !== HASH_LENGTH) {
      return refusal(REFUSAL_INVALID);
    }
    const deviceAddress = await this._deviceAddress(caller);
    this.subscriptions.unsubscribe(deviceAddress, data);
    return accept();
  }

  /**
   * `/channel/publish` (§4.2): validate, check the stamp, store under the
   * derived id, fan out.
   *
   * @param {any} data - `[bin(16) channel, bin post, bin(32) stamp|nil]`
   * @param {LinkSession} _session
   * @param {import("@reticulum/core").Identity} caller
   * @returns {Promise<any>}
   * @private
   */
  async _handleChannelPublish(data, _session, caller) {
    if (!Array.isArray(data) || data.length !== 3)
      return refusal(REFUSAL_INVALID);
    const channelHash = data[0];
    const post = data[1];
    const stamp = data[2];
    if (
      !(channelHash instanceof Uint8Array) ||
      channelHash.length !== HASH_LENGTH ||
      !(post instanceof Uint8Array)
    ) {
      return refusal(REFUSAL_INVALID);
    }
    if (stamp !== null && stamp !== undefined) {
      if (!(stamp instanceof Uint8Array) || stamp.length !== STAMP_SIZE) {
        return refusal(REFUSAL_INVALID);
      }
    }
    if (post.length > POST_MAX_BYTES) return refusal(REFUSAL_TOO_LARGE);
    // is_distro: what is registered here as a Distro Address cannot be
    // posted under (§4.2, §5). Phase 2: no Distros yet.

    const deviceAddress = await this._deviceAddress(caller);
    const policy = this.policyFor(deviceAddress);
    const cost = policy.stampCost;
    const flexibility = policy.stampFlexibility;
    let stampValue = 0;
    if (stamp) {
      // A missing stamp is worth 0 (§4.2); a present one must meet
      // value >= cost - flexibility.
      stampValue = await channelStampValue(channelHash, post, stamp);
      if (stampValue < Math.max(0, cost - flexibility)) {
        return refusal(REFUSAL_STAMP_INVALID);
      }
    } else if (cost - flexibility > 0) {
      // A missing stamp among the refused ones (§4.2).
      return refusal(REFUSAL_STAMP_INVALID);
    }

    // The node looks for the id last: a post it would refuse is refused,
    // remembered or not (§4.2).
    const id = await ItemStore.itemId(channelHash, post);
    if (this.itemStore.remembers(id)) return accept();

    const stored = await this.itemStore.put(
      channelHash,
      post,
      stamp,
      stampValue,
    );
    if (!stored.stored) return refusal(REFUSAL_FAILED);

    await this._fanoutPost(channelHash, post);
    return accept();
  }

  /**
   * The Channel Fanout (§4.3): for each device subscribed to the channel at
   * this node, the poster's own device included.
   *
   *   if the device holds its link here:
   *       push /channel/delivery; done when it answers [true]
   *   otherwise, or when the push is not confirmed:
   *       queue the post for the device under the channel
   *       if its subscription has the wake flag: wake it (§6, Phase 3)
   *
   * @param {Uint8Array} channelHash
   * @param {Uint8Array} post
   * @private
   */
  async _fanoutPost(channelHash, post) {
    const subscribers = this.subscriptions.subscribersFor(channelHash);
    for (const sub of subscribers) {
      const session = this.sessions.liveSessionFor(sub.deviceAddress);
      if (session) {
        this._pushPost(session, channelHash, post).catch(() => {});
      } else {
        const policy = this.policyFor(sub.deviceAddress);
        this.deferred.enqueue(
          sub.deviceAddress,
          channelHash,
          post,
          policy.deferredQueueLimit,
        );
        // Wake it (§6) when its subscription has the wake flag — Phase 3.
      }
    }
  }

  /**
   * Pushes one post to a device holding its link (§3.4, §4.3). The device's
   * `[true]` is the proof of delivery, and anything else means the item was not
   * delivered, and the node goes on as if the device held no link.
   *
   * @param {LinkSession} session
   * @param {Uint8Array} channelHash
   * @param {Uint8Array} post
   * @private
   */
  async _pushPost(session, channelHash, post) {
    this.sessions.trackPush(session.linkId, channelHash, post);
    try {
      const answer = await session.link.request(PATH_CHANNEL_DELIVERY, [
        channelHash,
        post,
      ]);
      if (Array.isArray(answer) && answer[0] === true) {
        this.sessions.confirmPush(session.linkId, channelHash, post);
        return;
      }
      // A refusal (`failed`/`invalid`, §3.4) or any other answer: the item
      // was not delivered. The node writes the answer in its log and treats
      // every refusal alike (§3.4).
      log(
        "RFedNode",
        `push refused: ${JSON.stringify(answer)?.slice(0, 80)}`,
        LogLevel.NOTICE,
      );
      await this._undeliveredPush(session, channelHash, post);
    } catch (err) {
      // No answer within Reticulum's own timeout, or the link closed first.
      log(
        "RFedNode",
        `push not delivered: ${String(err).slice(0, 120)}`,
        LogLevel.NOTICE,
      );
      await this._undeliveredPush(session, channelHash, post);
    }
  }

  /**
   * An unconfirmed push: queue the item for the device under the channel,
   * and wake it when its subscription has the wake flag (§4.3, §3.4).
   *
   * @param {LinkSession} session
   * @param {Uint8Array} channelHash
   * @param {Uint8Array} post
   * @private
   */
  async _undeliveredPush(session, channelHash, post) {
    this.sessions.confirmPush(session.linkId, channelHash, post);
    if (!session.deviceAddressHex) return;
    const deviceAddress = fromHex(session.deviceAddressHex);
    const policy = this.policyFor(deviceAddress);
    this.deferred.enqueue(
      deviceAddress,
      channelHash,
      post,
      policy.deferredQueueLimit,
    );
    // Wake (§6) — Phase 3.
  }

  /**
   * `/channel/pull` (§4.4, §3.5): the caller's queued posts of that channel,
   * oldest first, one page. A page that holds anything is sent as a Resource
   * whatever its size, and the node takes those items off the queue when the
   * Resource is proven. If it is not proven they stay queued, at the front.
   * An empty page is an ordinary answer.
   *
   * @param {any} data - `bin(16)` channel.
   * @param {Uint8Array} requestId
   * @param {LinkSession} session
   * @param {import("@reticulum/core").Identity} caller
   * @returns {Promise<any>}
   * @private
   */
  async _handleChannelPull(data, requestId, session, caller) {
    if (!(data instanceof Uint8Array) || data.length !== HASH_LENGTH) {
      return refusal(REFUSAL_INVALID);
    }
    const deviceAddress = await this._deviceAddress(caller);
    const policy = this.policyFor(deviceAddress);
    const page = this.deferred.peekBatch(
      deviceAddress,
      data,
      policy.deferredPullBatchLimit,
      PULL_PAGE_BYTES,
    );
    if (!page) return [true, [], false];

    const more =
      this.deferred.pendingForChannel(deviceAddress, data) > page.posts.length;
    const packed = MicroMsgPack.encode([requestId, [true, page.posts, more]]);
    // A page that holds anything goes as a Resource (§3.5).
    const resource = new Resource({
      data: packed,
      link: session.link,
      isResponse: true,
      requestId,
    });
    resource.addEventListener("complete", () => {
      this.deferred.confirmTake(page.entries);
    });
    resource.addEventListener("failed", () => {
      this.deferred.releaseTo(page.entries);
    });
    await resource.advertise();
    // The response travels as the Resource; suppress the ordinary one.
    return null;
  }

  /**
   * `/forget` (§3.6): ends everything the caller has registered at the node,
   * at once. Nothing that waits is deleted. Answers `[true]`, also when
   * nothing was registered. A device may send it in place of its hello.
   *
   * @param {LinkSession} _session
   * @param {import("@reticulum/core").Identity} caller
   * @returns {Promise<any>}
   * @private
   */
  async _handleForget(_session, caller) {
    const deviceAddress = await this._deviceAddress(caller);
    this.subscriptions.drop(deviceAddress);
    // Relays (§6.2) and Distro registrations (§5.1) end here in later
    // phases. The registration now lasts only while the device holds its
    // link here; when the link closes it ends (§3.6).
    return accept();
  }

  /**
   * Periodic maintenance (§10). A runner calls this hourly: expiry of
   * subscriptions (30 days after the last hello), queue entries (7 days),
   * stored items (30 days) and remembered ids (180 days).
   *
   * @returns {{ subscriptionsExpired: number, deferredExpired: number, itemsExpired: number }}
   */
  tickMaintenance() {
    const subs = this.subscriptions.prune();
    const deferred = this.deferred.prune();
    const items = this.itemStore.prune();
    return {
      subscriptionsExpired: subs.expired,
      deferredExpired: deferred.expired,
      itemsExpired: items.expired,
    };
  }
}

/** A link session's stored device hex → bytes helper.
 * @param {string} hex @returns {Uint8Array} */
function fromHex(hex) {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}
