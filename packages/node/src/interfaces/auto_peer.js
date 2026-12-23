/**
 * @file auto_peer.js
 * @description Per-peer data interface spawned by {@link AutoInterface} for each
 *   discovered peer, the JS counterpart of the Python reference's
 *   AutoInterfacePeer.
 *
 * One RNS packet per UDP datagram, **no KISS/HDLC framing** (unlike the
 * TCP/WebSocket interfaces). So this peer serializes/deserializes `Packet`
 * objects directly against the parent's per-interface data socket, bypassing
 * `framer.js` entirely. Outbound packets written to its `writable` are
 * serialized and sent to the peer's (scoped) link-local address on the data
 * port. Inbound datagrams routed from the parent's data socket are
 * deserialized, de-duplicated against the parent's shared deque, and dispatched
 * as `"packet"` events.
 */
import { Identity } from "@reticulum/core/src/core/identity.js";
import { Packet } from "@reticulum/core/src/core/packet.js";
import { Interface } from "@reticulum/core/src/interfaces/base.js";
import { LogLevel, log } from "@reticulum/core/src/utils/log.js";

/**
 * The AutoInterface hardware MTU (Python `AutoInterface.HW_MTU`): the largest
 * datagram the link-layer can carry in one piece. AutoInterface declares
 * `FIXED_MTU = True` in the Python reference, so this value is always exposed
 * for link MTU discovery, so links egressing through an AutoInterface peer
 * propose 1196 bytes instead of the protocol MTU (500).
 * @type {number}
 */
export const AUTO_INTERFACE_HW_MTU = 1196;

/**
 * @typedef {Object} AutoInterfacePeerOptions
 * @property {import("./auto.js").AutoInterface} parent - The owning
 *   AutoInterface, which owns the shared data sockets and the dedup deque.
 * @property {string} address - The peer's descope'd (no `%scope`) link-local
 *   address. Used both as the peer identity and (re-scoped) as the send
 *   destination.
 * @property {string} ifname - The local interface the peer was discovered on.
 *   Outbound datagrams are sent from that interface's data socket and scoped
 *   with `%ifname`.
 * @property {string} [name] - Interface name (defaults from address/ifname).
 * @property {number} [ifacSize] - IFAC field size, inherited from the parent.
 * @property {string} [networkName] - Shared IFAC network name, inherited from
 *   the parent (`ifac_netname`).
 * @property {string} [passphrase] - Shared IFAC passphrase, inherited from the
 *   parent (`ifac_netkey`).
 */

/**
 * One discovered peer's data interface.
 *
 * Lifecycle: created by {@link AutoInterface#addPeer} on first authenticated
 * discovery, `connect()`ed (which sets up the inbound/outbound streams), and
 * registered with the transport. `disconnect()` closes its inbound stream,
 * which ends the inbound loop and dispatches `"closed"` so an attached
 * transport removes it.
 * @extends Interface
 */
export class AutoInterfacePeer extends Interface {
  /**
   * Creates a peer data interface. Streams are opened by {@link connect}.
   * @param {AutoInterfacePeerOptions} options
   */
  constructor(options) {
    super();
    this.parentInterface = options.parent;
    this.address = options.address;
    this.ifname = options.ifname;
    this.name = options.name || `auto-peer-${this.ifname}/${this.address}`;
    /** @type {number} */
    this.ifacSize = options.ifacSize || 0;
    /** @type {string|null} */
    this.ifacNetname = options.networkName || null;
    /** @type {string|null} */
    this.ifacNetkey = options.passphrase || null;
    /**
     * Nominal bitrate, overwritten by the parent {@link AutoInterface} at
     * spawn time so spawned peers inherit its (possibly configured) rate.
     * Defaults to the 10 Mbit/s `AutoInterface.BITRATE_GUESS`.
     * @type {number}
     */
    this.bitrate = 10000000;
    /**
     * Hardware MTU, inherited from the parent {@link AutoInterface} (Python
     * `AutoInterfacePeer`: `self.HW_MTU = self.owner.HW_MTU` under
     * `FIXED_MTU = True`). Feeds link MTU discovery.
     * @type {number}
     */
    this.hwMtu = options.parent?.hwMtu ?? AUTO_INTERFACE_HW_MTU;
    /** @type {any} */
    this._readable = null;
    /** @type {any} */
    this._writable = null;
    /** @type {any} */
    this._inboundController = null;
    /** @type {Promise<void> | null} */
    this._loopPromise = null;
    this.online = false;
    /** @type {boolean} */
    this._closed = false;
  }

  /** @returns {boolean} */
  get isOpen() {
    return this.online;
  }

  /** @returns {any} */
  get readable() {
    return this._readable;
  }

  /** @returns {any} */
  get writable() {
    return this._writable;
  }

  /**
   * Sets up the inbound/outbound streams and marks the peer online. There is no
   * socket to dial here. The parent's data socket drives inbound, and outbound
   * rides the parent's data socket too.
   * @returns {Promise<void>}
   */
  async connect() {
    this._readable = new ReadableStream({
      start: (controller) => {
        this._inboundController = controller;
      },
      cancel: () => {
        this._inboundController = null;
      },
    });
    this._writable = new WritableStream({
      write: (/** @type {Packet} */ packet) => this._processOutgoing(packet),
    });
    this.online = true;
    this._loopPromise = this._startInboundLoop();
  }

  /**
   * Tears down the peer. Closing the inbound controller ends the inbound loop
   * and dispatches `"closed"`, so an attached transport removes the interface.
   * @returns {Promise<void>}
   */
  async disconnect() {
    this.online = false;
    if (this._inboundController) {
      try {
        this._inboundController.close();
      } catch (_e) {
        // already closed/errored
      }
      this._inboundController = null;
    }
    if (this._loopPromise) {
      await this._loopPromise;
    }
  }

  /**
   * Handles an inbound datagram routed from the parent's data socket: computes
   * its hash, drops it if the parent's multi-interface dedup deque already saw
   * it recently, refreshes the peer, deserializes it, and enqueues the packet
   * for the inbound loop to dispatch.
   *
   * Matching the Python reference's peer inbound handling, the raw bytes are
   * hashed for dedup (`SHA-256`) and deserialized
   * directly, with no KISS unframing.
   * @param {Uint8Array} data
   * @returns {Promise<void>}
   */
  async processIncoming(data) {
    if (!this.online || !this.parentInterface.online) return;

    const hash = await Identity.fullHash(data);
    if (this.parentInterface._isDuplicate(hash)) return;

    this.parentInterface.refreshPeer(this.address);

    let packet;
    try {
      const opened = await this._openRaw(data);
      if (!opened) return;
      packet = Packet.deserialize(opened);
    } catch (/** @type {any} */ e) {
      log(
        "AutoInterface",
        `${this} failed to parse incoming packet: ${e.message}`,
        LogLevel.WARNING,
      );
      return;
    }

    if (this._inboundController) {
      this._inboundController.enqueue(packet);
    }
  }

  /**
   * Serializes an outbound packet and sends it to the peer over the parent's
   * data socket for this interface. No KISS framing: one raw RNS packet per
   * datagram, matching the Python reference's peer outbound handling.
   * @param {Packet} packet
   * @returns {Promise<void>}
   * @private
   */
  async _processOutgoing(packet) {
    if (!this.online) return;
    this._recordOutbound(packet);
    let data = packet.serialize();
    data = await this._sealRaw(data);
    this.parentInterface._sendData(this.address, this.ifname, data);
  }

  /**
   * Reads packets from the inbound stream and dispatches them as `"packet"`
   * events. Ends with `"closed"` when the stream closes (that is, on disconnect).
   * @returns {Promise<void>}
   * @private
   */
  async _startInboundLoop() {
    if (!this._readable) return;
    const reader = this._readable.getReader();
    try {
      while (true) {
        const { value: packet, done } = await reader.read();
        if (done) {
          if (!this._closed) {
            this._closed = true;
            this.dispatchEvent(new CustomEvent("closed"));
          }
          break;
        }
        this._dispatchPacket(packet);
      }
    } catch (e) {
      if (
        /** @type {any} */ (e).name === "AbortError" ||
        /** @type {any} */ (e).code === "ABORT_ERR"
      ) {
        if (!this._closed) {
          this._closed = true;
          this.dispatchEvent(new CustomEvent("closed"));
        }
      } else {
        this.dispatchEvent(
          new CustomEvent("error", { detail: /** @type {any} */ (e) }),
        );
      }
    } finally {
      try {
        reader.releaseLock();
      } catch (_e) {
        // already released
      }
    }
  }

  /** @returns {string} */
  toString() {
    return `AutoInterfacePeer[${this.ifname}/${this.address}]`;
  }
}
