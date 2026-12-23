/**
 * @file peer.js
 * @description Outbound side of the LXMF propagation peer-mesh sync
 *   (§5.8.4 / `LXMF/LXMPeer.py`). An {@link LXMPeer} drives a single
 *   one-way sync from this node to a peered propagation node: it presents a
 *   peering key, offers the messages the peer does not yet have, and transfers
 *   the ones it wants as a Resource (the same `msgpack([time,[lxmf_data‖stamp]])`
 *   container format used for client submits).
 *
 *   Peer state (handled/unhandled message sets) lives on the shared
 *   {@link MessageStore}, and this class only owns the sync state machine and the
 *   per-peer peering key and statistics. There is no background worker thread.
 *   {@link LXMRouter.syncPeers} drives `sync()` explicitly.
 */

import {
  Destination,
  DestType,
  LogLevel,
  log,
  Resource,
  toHex,
} from "@reticulum/core";
import {
  APP_NAME,
  DEFAULT_SYNC_STRATEGY,
  OFFER_REQUEST_PATH,
  PEER_ERROR_THROTTLED,
  PN_STAMP_THROTTLE_SECS,
  RESOURCE_TRANSFER_TIMEOUT_MS,
  SYNC_BACKOFF_STEP_SECS,
} from "./constants.js";
import { packPropagationContainer } from "./propagation.js";
import { generateStamp, WORKBLOCK_EXPAND_ROUNDS_PEERING } from "./stamper.js";

/**
 * Sync state machine (mirrors `LXMPeer.IDLE … RESOURCE_TRANSFERRING`).
 * @enum {number}
 */
export const PeerState = Object.freeze({
  IDLE: 0x00,
  LINK_ESTABLISHING: 0x01,
  LINK_READY: 0x02,
  REQUEST_SENT: 0x03,
  RESPONSE_RECEIVED: 0x04,
  RESOURCE_TRANSFERRING: 0x05,
});

/** Concatenates two byte arrays. @param {Uint8Array} a @param {Uint8Array} b */
function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * A peering relationship with another propagation node. One-way sync driver.
 */
export class LXMPeer {
  /**
   * @param {import("./router.js").LXMRouter} router
   * @param {Uint8Array} destinationHash Peer's `lxmf.propagation` dest hash.
   * @param {number} [syncStrategy] {@link DEFAULT_SYNC_STRATEGY}.
   */
  constructor(router, destinationHash, syncStrategy = DEFAULT_SYNC_STRATEGY) {
    this.router = router;
    this.destinationHash = destinationHash;
    this.alive = false;
    this.lastHeard = 0;
    this.syncStrategy = syncStrategy;

    // Negotiated from the peer's advertised app_data on `LXMRouter.peer`.
    this.peeringKey = null;
    /** @type {number|null} */
    this.peeringCost = null;
    /** @type {number|null} */
    this.propagationStampCost = null;
    /** @type {number|null} */
    this.propagationStampCostFlexibility = null;
    /** Per-message transfer limit (KB). @type {number|null} */
    this.propagationTransferLimit = null;
    /** Per-sync cumulative limit (KB). @type {number|null} */
    this.propagationSyncLimit = null;
    /** @type {Map<number, Uint8Array>|null} */
    this.metadata = null;

    /** @type {import("@reticulum/core").Link|null} */
    this.link = null;
    /** @type {number} */
    this.state = PeerState.IDLE;
    /** @type {Uint8Array[]} transient_ids carried by the last offer. */
    this.lastOffer = [];
    /**
     * Epoch seconds of the earliest next sync attempt (Python
     * `LXMPeer.next_sync_attempt`): failed syncs back off cumulatively, a
     * peer-reported throttle postpones, success resets both.
     */
    this.nextSyncAttempt = 0;
    /**
     * Current cumulative backoff (seconds), grows per attempt, and is reset when
     * the link becomes ready (Python `LXMPeer.sync_backoff`).
     */
    this.syncBackoff = 0;
    /**
     * Upper bound (ms) for waiting on the outbound message transfer. The JS
     * Resource has no sender-side watchdog, so a stalled receiver (a link
     * kept ACTIVE by keepalive pings while its application never pulls the
     * parts) would otherwise hold this sync's container buffers and the
     * link forever. Override for tests.
     * @type {number}
     */
    this.transferTimeoutMs = RESOURCE_TRANSFER_TIMEOUT_MS;

    // Statistics
    this.offered = 0; // messages offered to this peer
    this.outgoing = 0; // messages transferred to this peer
    this.incoming = 0; // messages received from this peer
  }

  /** Human-readable identifier. */
  get id() {
    return toHex(this.destinationHash);
  }

  /**
   * Whether a peering key of sufficient value has been generated for this peer.
   * @returns {boolean}
   */
  peeringKeyReady() {
    if (this.peeringCost == null) return false;
    if (Array.isArray(this.peeringKey) && this.peeringKey.length === 2) {
      const value = /** @type {number} */ (this.peeringKey[1]);
      if (value >= /** @type {number} */ (this.peeringCost)) return true;
      this.peeringKey = null; // value mismatch → regenerate
    }
    return false;
  }

  /**
   * Generates the peering key stamp over
   * `receivingIdentityHash ‖ offeringIdentityHash`
   * (`peerIdentity.hash ‖ this.router.identity.hash`), at the peer's advertised
   * peering cost. Returns true on success.
   * @returns {Promise<boolean>}
   */
  async generatePeeringKey() {
    if (this.peeringCost == null) return false;
    if (this.peeringKey) return true;
    const peerIdentity = await this.router.rns.transport.recallIdentity(
      this.destinationHash,
    );
    if (!peerIdentity) {
      log(
        "LXMF",
        `Cannot generate peering key for ${this.id}: peer identity unknown`,
        LogLevel.ERROR,
      );
      return false;
    }
    const localHash = this.router.identity.identityHash;
    const material = new Uint8Array(
      peerIdentity.identityHash.length + localHash.length,
    );
    material.set(peerIdentity.identityHash, 0); // receiving (peer) first
    material.set(localHash, peerIdentity.identityHash.length); // offering (us)
    const generated = await generateStamp(
      material,
      /** @type {number} */ (this.peeringCost),
      WORKBLOCK_EXPAND_ROUNDS_PEERING,
    );
    // Generation only returns null when aborted via a signal, which this
    // call never passes — treat a null result as peering failure.
    if (!generated) return false;
    const [peeringKey, value] = generated;
    if (value >= /** @type {number} */ (this.peeringCost)) {
      this.peeringKey = [peeringKey, value];
      return true;
    }
    return false;
  }

  /**
   * Runs one outbound sync pass: present peering key, offer unhandled messages,
   * transfer those the peer wants, then mark them handled.
   *
   * Resolves true if a transfer was attempted, false if the sync was postponed
   * (no peering key / nothing to offer / no link).
   * @returns {Promise<boolean>}
   */
  async sync() {
    // Python `sync_time_reached` gate: backoff and throttle postpone the
    // attempt.
    const nowSecs = Date.now() / 1000;
    if (nowSecs < this.nextSyncAttempt) {
      log(
        "LXMF",
        `Postponing sync with peer ${this.id} for ${Math.round(
          this.nextSyncAttempt - nowSecs,
        )}s (backoff ${this.syncBackoff}s)`,
        LogLevel.DEBUG,
      );
      return false;
    }
    // Python parity (`LXMPeer.sync`): a peer already mid-sync — link
    // establishing through resource transferring — is never re-entered.
    // Without this, an overlapping driver pass (the runner's sync interval
    // firing while a stalled transfer is still pending) starts a second link
    // and a second full container against the same peer, piling up
    // in-flight syncs.
    if (this.state !== PeerState.IDLE) {
      log(
        "LXMF",
        `Postponing sync with peer ${this.id}: a sync is already in progress`,
        LogLevel.DEBUG,
      );
      return false;
    }
    if (!this.peeringKeyReady()) {
      if (!(await this.generatePeeringKey()) || !this.peeringKeyReady()) {
        log(
          "LXMF",
          `Postponing sync with peer ${this.id}: peering key not ready`,
          LogLevel.DEBUG,
        );
        return false;
      }
    }

    const store = this.router.propagationNode?.store;
    if (!store) return false;

    const minAccepted = Math.max(
      0,
      (this.propagationStampCost ?? 0) -
        (this.propagationStampCostFlexibility ?? 0),
    );
    const unhandled = store.unhandledEntriesForPeer(
      this.destinationHash,
      minAccepted,
    );
    if (unhandled.length === 0) {
      log("LXMF", `No unhandled messages for peer ${this.id}`, LogLevel.DEBUG);
      return false;
    }

    // Establish a link to the peer's lxmf.propagation destination and identify.
    const peerIdentity = await this.router.rns.transport.recallIdentity(
      this.destinationHash,
    );
    if (!peerIdentity) return false;
    const peerDest = await Destination.OUT(
      APP_NAME + ".propagation",
      DestType.SINGLE,
      peerIdentity,
      this.router.rns,
    );
    // Everything from establishment onward runs inside the guarded region: a
    // failure of ANY step must reset the state machine (via _teardown in the
    // catch), otherwise the IDLE gate above would postpone this peer's syncs
    // forever. Establishment itself is included — a failed createLink leaves
    // `this.link` null, which _teardown handles.
    this.state = PeerState.LINK_ESTABLISHING;
    try {
      // Python LXMPeer: every attempt pre-arms a cumulative backoff, so a
      // peer that never reaches LINK_READY is retried at growing intervals
      // (12 min, 24 min, …) instead of every sync pass. Reset on success
      // (LINK_READY) below.
      this.syncBackoff += SYNC_BACKOFF_STEP_SECS;
      this.nextSyncAttempt = Date.now() / 1000 + this.syncBackoff;
      this.link = await peerDest.createLink();
      // Inject the compression provider: Python LXMPeer responses default to
      // auto-compress, so inbound Resources need bz2 to assemble (§10.2).
      // Harmless when absent.
      this.link.bz2 = this.router.rns.compressionProvider || undefined;
      await this.link.identify(this.router.identity);
      this.state = PeerState.LINK_READY;
      // The link is up and identified — the sync is actually proceeding.
      // Python resets the backoff at LINK_READY.
      this.syncBackoff = 0;
      this.nextSyncAttempt = 0;

      // Apply per-message and per-sync limits, building the offered id list.
      const offeredIds = [];
      let cumulative = 24; // structural overhead estimate
      const perMessageOverhead = 16;
      for (const u of unhandled) {
        const transferSize = u.size + perMessageOverhead;
        if (
          this.propagationTransferLimit != null &&
          transferSize > this.propagationTransferLimit * 1000
        ) {
          // Too large for this peer — treat as handled (won't transfer).
          store.markHandledForPeer(u.transientId, this.destinationHash);
          continue;
        }
        if (
          this.propagationSyncLimit != null &&
          cumulative + transferSize >= this.propagationSyncLimit * 1000
        ) {
          continue;
        }
        cumulative += transferSize;
        offeredIds.push(u.transientId);
      }

      if (offeredIds.length === 0) {
        this._teardown();
        return false;
      }

      const peeringKey = /** @type {[Uint8Array, number]} */ (this.peeringKey);
      const offer = [peeringKey[0], offeredIds];
      this.lastOffer = offeredIds;
      this.state = PeerState.REQUEST_SENT;
      log(
        "LXMF",
        `Offering ${offeredIds.length} message(s) to peer ${this.id}`,
        LogLevel.DEBUG,
      );
      const response = await this.link.request(OFFER_REQUEST_PATH, offer);

      // Python LXMPeer: a throttled peer postpones the next attempt by the
      // node's stamp throttle window and finishes this sync without touching
      // the handled-state of the offered messages.
      if (response === PEER_ERROR_THROTTLED) {
        log(
          "LXMF",
          `Peer ${this.id} is throttling syncs; postponing for ${PN_STAMP_THROTTLE_SECS}s`,
          LogLevel.DEBUG,
        );
        this.nextSyncAttempt = Date.now() / 1000 + PN_STAMP_THROTTLE_SECS;
        this._teardown();
        return false;
      }

      const wanted = this._interpretOfferResponse(response, store);
      if (wanted.length === 0) {
        log(
          "LXMF",
          `Peer ${this.id} did not request any messages; sync complete`,
          LogLevel.DEBUG,
        );
        this.offered += offeredIds.length;
        this._teardown();
        return false;
      }

      // Transfer the wanted messages as a Resource (stamped blobs).
      /** @type {Uint8Array[]} */
      const lxmfList = [];
      for (const tid of wanted) {
        const entry = store.get(tid);
        if (entry) lxmfList.push(concat(entry.lxmfData, entry.stampData));
      }
      const container = packPropagationContainer(lxmfList);
      this.state = PeerState.RESOURCE_TRANSFERRING;
      // Match the Python reference, which creates its transfer Resource with
      // default auto_compress (LXMPeer.py:464). Resource only flags the transfer
      // compressed when compression actually shrinks the data, so peers without
      // a provider are unaffected as long as ours can't shrink it either.
      const resource = new Resource({
        data: container,
        link: this.link,
        bz2: this.link.bz2,
      });
      await resource.advertise();
      // Wait for the full transfer + proof before tearing down the link,
      // otherwise the link closes mid-transfer and the peer never ingests.
      // Bounded by the transfer timeout: the JS Resource has no sender-side
      // watchdog, so a stalled receiver on a keepalive-sustained link would
      // otherwise hang this sync forever (the link would never go stale to
      // unwind it).
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `LXMF peer transfer timed out after ${this.transferTimeoutMs}ms`,
            ),
          );
        }, this.transferTimeoutMs);
        resource.whenComplete().then(
          (value) => {
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            clearTimeout(timer);
            reject(error);
          },
        );
      });

      for (const tid of wanted) {
        store.markHandledForPeer(tid, this.destinationHash);
      }
      this.offered += offeredIds.length;
      this.outgoing += wanted.length;
      this.alive = true;
      this.lastHeard = Date.now() / 1000;
      log(
        "LXMF",
        `Transferred ${wanted.length} message(s) to peer ${this.id}`,
        LogLevel.DEBUG,
      );
      this._teardown();
      return true;
    } catch (/** @type {any} */ err) {
      this._teardown();
      throw err;
    }
  }

  /**
   * Interprets an `/offer` response (`LXMPeer.offer_response`):
   *   - `false` → peer has everything offered (mark all handled, want nothing).
   *   - `true`  → peer wants everything offered.
   *   - `[ids]`: the peer wants that subset, and ids absent from the response are
   *     marked handled (the peer already received them elsewhere).
   *   - error code / other → want nothing.
   *
   * @param {any} response
   * @param {import("./message_store.js").MessageStore} store
   * @returns {Uint8Array[]} wanted transient_ids.
   * @private
   */
  _interpretOfferResponse(response, store) {
    if (response === false) {
      for (const tid of this.lastOffer) {
        store.markHandledForPeer(tid, this.destinationHash);
      }
      return [];
    }
    if (response === true) return [...this.lastOffer];
    if (Array.isArray(response)) {
      const set = new Set(response.map((t) => toHex(t)));
      for (const tid of this.lastOffer) {
        if (!set.has(toHex(tid))) {
          store.markHandledForPeer(tid, this.destinationHash);
        }
      }
      return /** @type {Uint8Array[]} */ (response);
    }
    log(
      "LXMF",
      `Peer ${this.id} offer error/unexpected response: ${response}`,
      LogLevel.DEBUG,
    );
    return [];
  }

  /** Tears down the sync link and returns to IDLE. @private */
  _teardown() {
    this.link?.teardown?.();
    this.link = null;
    this.state = PeerState.IDLE;
  }

  /** Operator name from advertised metadata, if present. @type {string|null} */
  get name() {
    const md = this.metadata;
    if (!md || typeof md !== "object") return null;
    const name = md.get(0x01);
    if (name instanceof Uint8Array) {
      try {
        return new TextDecoder().decode(name);
      } catch {
        return null;
      }
    }
    return null;
  }
}
