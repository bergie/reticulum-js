import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { Packet } from "@reticulum/core/src/core/packet.js";
import { Interface } from "@reticulum/core/src/interfaces/base.js";
import {
  base64ToBytes,
  bytesToBase64,
} from "@reticulum/core/src/utils/encoding.js";
import { LogLevel, log } from "@reticulum/core/src/utils/log.js";

/**
 * @file http_server.js
 * @description HTTP POST exchange server (Node.js), a drop-in replacement for
 *   the third-party Reticulum-post PHP router.
 *
 * This module is Node-only (`node:http` and `node:crypto`), and it is kept separate
 * from `http.js` so the {@link HttpPostClientInterface} stays platform-neutral
 * and importable in non-Node runtimes.
 *
 * The server is the server-side half of the HTTP exchange protocol documented
 * in `http.js`. For each registered remote client it spawns an
 * {@link HttpPostPeerInterface} and emits it via the `connection` event, so a
 * `Reticulum`/`TransportCore` can attach it like any other interface. Per-peer
 * outbound queues hold packets the local Transport routes toward a peer until
 * its next `/exchange` poll drains them.
 */

/**
 * @typedef {Object} HttpPostPeerInterfaceOptions
 * @property {string} interfaceId - Opaque id minted by the server at register.
 * @property {string} sessionToken - Opaque token minted by the server.
 * @property {string} [name] - Interface name (defaults from interfaceId).
 * @property {number} [ifacSize] - Optional IFAC field size (reserved for the
 *   future IFAC name and passphrase enhancement, not yet applied).
 * @property {string} [networkName] - Shared IFAC network name (`ifac_netname`).
 * @property {string} [passphrase] - Shared IFAC passphrase (`ifac_netkey`).
 */

/**
 * The server-side half of an HTTP exchange virtual link.
 *
 * Spawned by {@link HttpPostServerInterface} for each registered remote client.
 * Its `readable` is fed from `/exchange` POST bodies (packets the remote client
 * uploaded) and its `writable` collects packets the local Transport routes
 * toward this peer. Those are drained into the next `/exchange` response.
 *
 * This is an internal class, so it is not registered in the interface registry.
 * @extends Interface
 */
export class HttpPostPeerInterface extends Interface {
  /**
   * Creates a server-side peer.
   * @param {HttpPostPeerInterfaceOptions} options
   */
  constructor(options) {
    super();
    this.interfaceId = options.interfaceId;
    this.sessionToken = options.sessionToken;
    this.name = options.name || `http-peer-${options.interfaceId.slice(0, 8)}`;
    this.ifacSize = options.ifacSize || 0;
    /** @type {string|null} */
    this.ifacNetname = options.networkName || null;
    /** @type {string|null} */
    this.ifacNetkey = options.passphrase || null;
    /**
     * Nominal bitrate, overwritten by the parent
     * {@link HttpPostServerInterface} at spawn time. Defaults to 1 Mbit/s
     * matching the client default.
     * @type {number}
     */
    this.bitrate = 1000000;

    /** @type {Uint8Array[]} packets queued for delivery to the remote client */
    this._outboundQueue = [];
    /** @type {number} */
    this._deliverySeq = 0;
    /** @type {number} */
    this.lastSeen = Date.now();

    /** @type {boolean} */
    this.online = false;
    /** @type {any} */
    this._readable = null;
    /** @type {any} */
    this._writable = null;
    /** @type {any} */
    this._inboundController = null;
    /** @type {Promise<void> | null} */
    this._loopPromise = null;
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
   * Sets up the inbound/outbound streams and marks the peer online. There is
   * no network to dial. The peer is driven by the server's `/exchange`
   * handler.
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
      write: async (
        /** @type {import("@reticulum/core/src/core/packet.js").Packet} */ packet,
      ) => {
        this._recordOutbound(packet);
        let raw = packet.serialize();
        raw = await this._sealRaw(raw);
        this._outboundQueue.push(raw);
      },
    });
    this.online = true;
    this._loopPromise = this._startInboundLoop();
  }

  /**
   * Tears down the peer. Closing the inbound controller ends the inbound loop
   * and dispatches `closed`, so an attached Transport removes the interface.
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
   * Feeds packets uploaded by the remote client (base64 strings from a
   * `/exchange` request body) into the inbound stream.
   * @param {string[]} packetsBase64
   */
  async ingest(packetsBase64) {
    this.touch();
    for (const entry of packetsBase64) {
      if (typeof entry !== "string" || entry === "") continue;
      try {
        const opened = await this._openRaw(base64ToBytes(entry));
        if (!opened) continue;
        const packet = Packet.deserialize(opened);
        if (this._inboundController) {
          this._inboundController.enqueue(packet);
        }
      } catch (/** @type {any} */ e) {
        log(
          "HttpExchange",
          `Peer failed to parse incoming packet: ${e.message}`,
          LogLevel.WARNING,
        );
      }
    }
  }

  /**
   * Drains up to `maxPackets` queued outbound packets and returns them as
   * base64, with a delivery batch id when non-empty.
   *
   * Delivery is **once**: the queue is spliced, never redelivered (per the v1
   * reliability decision). The batch id is generated so wire-compatible
   * clients that ack batches keep working, but unacked batches are not resent.
   * @param {number} maxPackets
   * @returns {{ packets: string[], batchId: string | null }}
   */
  drainOutbound(maxPackets) {
    this.touch();
    const count = Math.max(0, Math.min(maxPackets, this._outboundQueue.length));
    if (count === 0) return { packets: [], batchId: null };
    const drained = this._outboundQueue.splice(0, count);
    const batchId = `srv-${this.interfaceId.slice(0, 8)}-${++this
      ._deliverySeq}`;
    return { packets: drained.map((b) => bytesToBase64(b)), batchId };
  }

  /** Updates the last-seen timestamp, and it is called on every `/exchange`. */
  touch() {
    this.lastSeen = Date.now();
  }

  /**
   * Reads packets from the inbound stream and dispatches them.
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
      reader.releaseLock();
    }
  }
}

/**
 * @typedef {Object} HttpPostServerInterfaceOptions
 * @property {number} listenPort - TCP port to listen on.
 * @property {string} [listenIp="0.0.0.0"] - Address to bind the listener to.
 * @property {string} [name] - Interface name.
 * @property {number} [idleExchangeIntervalMs=1000] - Poll interval advertised
 *   to clients via `idle_exchange_interval_ms`.
 * @property {number} [peerIdleTimeoutMs=60000] - Registered peers idle longer
 *   than this (no `/exchange` within the window) are reaped.
 * @property {number} [maxBatchPackets=64] - Maximum packets delivered per
 *   exchange response.
 * @property {number} [maxPacketBytes=500] - Maximum packet size advertised to
 *   clients.
 * @property {number} [maxRequestBodyBytes=2097152] - Hard cap on the size of
 *   an inbound request body, enforced before any auth or parsing. Defends
 *   against an anonymous OOM via a single oversized POST.
 * @property {number} [requestTimeoutMs=30000] - Node HTTP `requestTimeout`.
 *   Defends against slowloris-style connection exhaustion.
 * @property {number} [headersTimeoutMs=30000] - Node HTTP `headersTimeout`
 *   (at most `requestTimeoutMs`, and clamped if not).
 * @property {number} [ifacSize=0] - Optional IFAC field size (reserved).
 * @property {string} [networkName] - Shared IFAC network name (`ifac_netname`).
 * @property {string} [passphrase] - Shared IFAC passphrase (`ifac_netkey`).
 */

/**
 * Reticulum interface that listens for inbound HTTP POST exchange clients.
 *
 * A Node.js replacement for the third-party Reticulum-post PHP router: a full
 * backbone whose HTTP adapter lets polling clients attach as interfaces. For
 * each registered client it spawns an {@link HttpPostPeerInterface} and emits
 * it via the `connection` event (the same mechanism
 * `Reticulum.addInterface()` consumes), mirroring {@link TCPServerInterface}.
 *
 * Because we are a long-lived process with an in-memory Transport, we shed the
 * PHP router's SQLite complexity: path state lives in `TransportCore` and
 * per-peer queues live in memory on each spawned peer.
 * @extends Interface
 */
export class HttpPostServerInterface extends Interface {
  /**
   * Returns the JSON Schema describing the options accepted by the
   * {@link HttpPostServerInterface} constructor.
   * @returns {Record<string, any>} A JSON Schema object.
   */
  static getConfigurationSchema() {
    const base = Interface.getConfigurationSchema();
    return {
      ...base,
      title: "HTTP POST Server Interface",
      description:
        "Node.js replacement for the third-party Reticulum-post PHP router. " +
        "Listens for inbound HTTP exchange clients and spawns a peer " +
        "interface per registered client. Non-canonical: no Python " +
        "reference equivalent.",
      properties: {
        ...base.properties,
        listenIp: {
          type: "string",
          default: "0.0.0.0",
          examples: ["0.0.0.0", "127.0.0.1"],
          description: "Address to bind the HTTP listener to.",
        },
        listenPort: {
          type: "integer",
          minimum: 0,
          maximum: 65535,
          examples: [8080],
          description: "TCP port to listen on.",
        },
        idleExchangeIntervalMs: {
          type: "integer",
          minimum: 100,
          default: 1000,
          description: "Poll interval advertised to clients.",
        },
        peerIdleTimeoutMs: {
          type: "integer",
          minimum: 100,
          default: 60000,
          description:
            "Registered peers idle longer than this are reaped (ms).",
        },
        maxBatchPackets: {
          type: "integer",
          minimum: 1,
          default: 64,
          description: "Maximum packets delivered per exchange.",
        },
        maxRequestBodyBytes: {
          type: "integer",
          minimum: 1024,
          default: 2097152,
          description:
            "Hard cap on an inbound request body before auth/parsing.",
        },
        requestTimeoutMs: {
          type: "integer",
          minimum: 1000,
          default: 30000,
          description: "Node HTTP requestTimeout (slowloris defense).",
        },
        headersTimeoutMs: {
          type: "integer",
          minimum: 1000,
          default: 30000,
          description:
            "Node HTTP headersTimeout (slowloris defense; must be <= requestTimeoutMs).",
        },
      },
      required: ["listenPort"],
      additionalProperties: false,
    };
  }

  /**
   * Creates an HTTP POST server interface.
   * @param {HttpPostServerInterfaceOptions} options
   */
  constructor(options) {
    super();
    this.listenIp = options.listenIp || "0.0.0.0";
    this.listenPort = options.listenPort;
    this.name =
      options.name || `http-server-${this.listenIp}:${this.listenPort}`;
    this.ifacSize = options.ifacSize || 0;
    /** @type {string|null} */
    this.ifacNetname = options.networkName || null;
    /** @type {string|null} */
    this.ifacNetkey = options.passphrase || null;
    /**
     * Nominal bitrate, inherited by spawned peer interfaces. JS-specific (no
     * Python equivalent). HTTP exchange is request/response with base64 and JSON
     * framing, so we assume a conservative 1 Mbit/s matching the client
     * default.
     * @type {number}
     */
    this.bitrate = 1000000;
    this.idleExchangeIntervalMs = options.idleExchangeIntervalMs ?? 1000;
    this.peerIdleTimeoutMs = options.peerIdleTimeoutMs ?? 60000;
    this.maxBatchPackets = options.maxBatchPackets ?? 64;
    this.maxPacketBytes = options.maxPacketBytes ?? 500;
    // Hardware MTU for link MTU discovery: the per-packet ceiling the server
    // actually enforces and advertises to clients (`max_packet_bytes`). At the
    // default 500 it equals the protocol MTU (signalling a no-op); raising
    // `maxPacketBytes` raises the MTU links through this interface propose.
    // JS-specific transport (no Python reference equivalent).
    this.hwMtu = this.maxPacketBytes;
    this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? 2 * 1024 * 1024;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30000;
    this.headersTimeoutMs = options.headersTimeoutMs ?? 30000;

    /** @type {import("node:http").Server | null} */
    this.server = null;
    /** @type {Map<string, HttpPostPeerInterface>} interface_id → peer */
    this.peersById = new Map();
    /** @type {Set<HttpPostPeerInterface>} spawned peers (TCPServer parity) */
    this.spawnedInterfaces = new Set();
    /** @type {Set<import("node:net").Socket>} */
    this._sockets = new Set();
    /** @type {ReturnType<typeof setInterval> | null} */
    this._reaperTimer = null;
    /** @type {boolean} */
    this.online = false;
  }

  /** @returns {boolean} */
  get isOpen() {
    return this.online;
  }

  /** Number of currently registered clients. */
  get clients() {
    return this.peersById.size;
  }

  /** @returns {any} */
  get readable() {
    throw new Error("HttpPostServerInterface.readable is not implemented");
  }

  /** @returns {any} */
  get writable() {
    throw new Error("HttpPostServerInterface.writable is not implemented");
  }

  /**
   * Starts the HTTP listener and the idle-peer reaper.
   * @returns {Promise<void>}
   */
  async connect() {
    const server = http.createServer(
      {
        // Defend against slowloris-style connection exhaustion: cap how long
        // the server will wait for a complete request/headers. Node requires
        // headersTimeout <= requestTimeout, so clamp defensively.
        requestTimeout: this.requestTimeoutMs,
        headersTimeout: Math.min(this.headersTimeoutMs, this.requestTimeoutMs),
      },
      (req, res) => {
        this._handleRequest(req, res);
      },
    );
    this.server = server;
    server.on("connection", (/** @type {any} */ socket) => {
      this._sockets.add(socket);
      socket.on("close", () => this._sockets.delete(socket));
    });
    server.on("error", (/** @type {any} */ err) => {
      this.dispatchEvent(new CustomEvent("error", { detail: err }));
    });

    await /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        server.on("error", reject);
        server.listen(this.listenPort, this.listenIp, () => {
          this.online = true;
          this.dispatchEvent(
            new CustomEvent("connected", {
              detail: {
                listenIp: this.listenIp,
                listenPort: this.listenPort,
              },
            }),
          );
          resolve();
        });
      })
    );

    // Reap idle peers roughly every timeout/2 (floored so short timeouts still
    // poll reasonably often).
    const interval = Math.max(500, Math.floor(this.peerIdleTimeoutMs / 2));
    this._reaperTimer = setInterval(() => this._reap(), interval);
    log(
      "HttpExchange",
      `HTTP server listening on ${this.listenIp}:${this.listenPort}`,
      LogLevel.NOTICE,
    );
  }

  /**
   * Closes the HTTP server, disconnects all spawned peers, and stops the
   * reaper.
   * @returns {Promise<void>}
   */
  async disconnect() {
    if (this._reaperTimer) {
      clearInterval(this._reaperTimer);
      this._reaperTimer = null;
    }
    const peers = Array.from(this.peersById.values());
    this.peersById.clear();
    this.spawnedInterfaces.clear();
    await Promise.all(peers.map((peer) => peer.disconnect()));
    if (this.server) {
      const server = this.server;
      for (const socket of this._sockets) {
        try {
          socket.destroy();
        } catch (_e) {
          // ignore
        }
      }
      this._sockets.clear();
      await /** @type {Promise<void>} */ (
        new Promise((resolve) => server.close(() => resolve()))
      );
      this.server = null;
    }
    this.online = false;
    this.dispatchEvent(new CustomEvent("closed"));
  }

  // ---- Request handling ----

  /**
   * Routes an inbound HTTP request to the register/exchange handlers.
   * @param {import("node:http").IncomingMessage} req
   * @param {import("node:http").ServerResponse} res
   * @private
   */
  async _handleRequest(req, res) {
    let body = "";
    let tooLarge = false;
    try {
      for await (const chunk of req) {
        if (tooLarge) {
          // Keep draining (and discarding) the remainder so the client sees
          // the response: Bun's node:http server drops an early response when
          // the request body is left unconsumed.
          continue;
        }
        body += chunk;
        // Unauthenticated flood defense: cap the buffered body BEFORE any
        // auth or JSON.parse. Chunks past the cap are drained without being
        // accumulated so a single anonymous oversized POST cannot OOM the
        // process by string-concatenating the entire body into memory.
        if (body.length > this.maxRequestBodyBytes) {
          tooLarge = true;
        }
      }
    } catch (_e) {
      // client disconnected mid-body; nothing to respond to
      return;
    }
    if (tooLarge) {
      // Reject the oversized request.
      if (!res.headersSent) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request body too large" }));
      }
      return;
    }
    /** @type {Record<string, any>} */
    let json = {};
    try {
      json = body ? JSON.parse(body) : {};
    } catch (_e) {
      // malformed JSON → treat as empty body
    }

    try {
      if (req.method === "POST" && req.url === "/v1/interfaces/register") {
        await this._handleRegister(json, res);
        return;
      }
      if (req.method === "POST" && req.url === "/v1/interfaces/exchange") {
        this._handleExchange(json, res);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (/** @type {any} */ err) {
      log(
        "HttpExchange",
        `Server request error: ${err.message}`,
        LogLevel.ERROR,
      );
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Internal server error" }));
      }
    }
  }

  /**
   * Handles `POST /v1/interfaces/register`: mints credentials, spawns a peer,
   * emits `connection`, and responds with the credentials + limits.
   * @param {Record<string, any>} json
   * @param {import("node:http").ServerResponse} res
   * @private
   */
  async _handleRegister(json, res) {
    const interfaceId = `iface-${randomBytes(8).toString("hex")}`;
    const sessionToken = `sess-${randomBytes(16).toString("hex")}`;
    const peer = new HttpPostPeerInterface({
      interfaceId,
      sessionToken,
      name: typeof json.name === "string" && json.name ? json.name : undefined,
      ifacSize: this.ifacSize,
      networkName: this.ifacNetname ?? undefined,
      passphrase: this.ifacNetkey ?? undefined,
    });
    // Inherit the server's nominal bitrate and gravity (Python reference
    // 1.5.5, 1d9ebe8c).
    peer.bitrate = this.bitrate;
    peer.gravity = this.gravity;
    // Inherit the server's hardware MTU (the enforced `maxPacketBytes`)
    // so links learned via this peer propose the same ceiling.
    peer.hwMtu = this.hwMtu;
    // connect() is synchronous through stream setup, so writable is ready
    // before the `connection` event fires.
    await peer.connect();
    this.peersById.set(interfaceId, peer);
    this.spawnedInterfaces.add(peer);
    log(
      "HttpExchange",
      `Registered peer ${interfaceId.slice(0, 8)}... ("${peer.name}")`,
      LogLevel.NOTICE,
    );
    this.dispatchEvent(new CustomEvent("connection", { detail: peer }));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        interface_id: interfaceId,
        session_token: sessionToken,
        max_batch_packets: this.maxBatchPackets,
        max_packet_bytes: this.maxPacketBytes,
        idle_exchange_interval_ms: this.idleExchangeIntervalMs,
      }),
    );
  }

  /**
   * Handles `POST /v1/interfaces/exchange`: authenticates the peer, ingests
   * uploaded packets, and drains queued outbound packets into the response.
   *
   * `ack_batch_ids` are accepted but, in v1 deliver-once mode, not acted upon.
   * @param {Record<string, any>} json
   * @param {import("node:http").ServerResponse} res
   * @private
   */
  _handleExchange(json, res) {
    const peer = this.peersById.get(json.interface_id);
    if (
      !peer ||
      !this._constantTimeTokenEquals(peer.sessionToken, json.session_token)
    ) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid interface credentials" }));
      return;
    }
    peer.touch();

    // Inbound cap mirrors the outbound one (maxBatchPackets) and bounds each
    // entry so a single oversized base64 blob can't reach base64ToBytes and
    // allocate a huge buffer before the per-packet parse try/catch runs.
    const posted = Array.isArray(json.packets) ? json.packets : [];
    const maxEntryBytes = this.maxPacketBytes * 2; // base64 ≈ 1.37× + margin
    const capped = posted
      .slice(0, this.maxBatchPackets)
      .filter(
        (entry) =>
          typeof entry === "string" &&
          entry !== "" &&
          entry.length <= maxEntryBytes,
      );
    peer.ingest(capped);

    const requestCap =
      typeof json.max_packets === "number"
        ? json.max_packets
        : this.maxBatchPackets;
    const limit = Math.min(requestCap, this.maxBatchPackets);
    const { packets, batchId } = peer.drainOutbound(limit);

    /** @type {Record<string, any>} */
    const resp = {
      delivery_packets: packets,
      idle_exchange_interval_ms: this.idleExchangeIntervalMs,
    };
    if (batchId) resp.delivery_batch_id = batchId;

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(resp));
  }

  /**
   * Constant-time comparison of two opaque session tokens. The tokens are
   * server-minted and fixed-length, so the length check leaks nothing. The
   * byte-wise compare uses crypto.timingSafeEqual to avoid a timing oracle on
   * the token value.
   * @param {string} expected
   * @param {unknown} received
   * @returns {boolean}
   * @private
   */
  _constantTimeTokenEquals(expected, received) {
    if (typeof expected !== "string" || typeof received !== "string")
      return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(received);
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  /**
   * Removes peers that have not exchanged within `peerIdleTimeoutMs`.
   * Disconnecting a peer closes its inbound controller → `closed` event → an
   * attached Transport removes it.
   * @private
   */
  _reap() {
    const now = Date.now();
    for (const peer of Array.from(this.peersById.values())) {
      if (now - peer.lastSeen > this.peerIdleTimeoutMs) {
        log(
          "HttpExchange",
          `Reaping idle peer ${peer.interfaceId.slice(0, 8)}...`,
          LogLevel.NOTICE,
        );
        this.peersById.delete(peer.interfaceId);
        this.spawnedInterfaces.delete(peer);
        // Fire-and-forget: a failing disconnect (e.g. the inbound loop's
        // promise rejecting) must not become an unhandled rejection.
        peer
          .disconnect()
          .catch((/** @type {any} */ e) =>
            log(
              "HttpExchange",
              `Idle peer disconnect failed: ${e}`,
              LogLevel.DEBUG,
            ),
          );
      }
    }
  }
}
