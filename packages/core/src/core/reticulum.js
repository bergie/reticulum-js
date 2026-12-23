import { Persistor } from "../storage/persistor.js";
import { InterfaceDiscovery } from "../transport/discovery.js";
import { TransportCore } from "../transport/transport.js";
import { toHex } from "../utils/encoding.js";
import { LogLevel, log, setLogLevel } from "../utils/log.js";
import { IFAC_MIN_SIZE, IFAC_SALT } from "./ifac.js";
import { Packet } from "./packet.js";

/**
 * The primary entry point and orchestrator for the Reticulum Network System.
 * @description The Reticulum class orchestrates the transport and local destinations.
 */
export class Reticulum {
  /**
   * Minimum acceptable interface bitrate in bits/s. A configured
   * bitrate below this is ignored so the interface keeps its default, used
   * for config-time validation only. It does **not** cause interfaces to be
   * skipped in routing. The reference implementations behave the same.
   */
  static MINIMUM_BITRATE = 5;
  /**
   * The network MTU in bytes (`RNS.Reticulum.MTU`). The largest packet the
   * network will carry, and feeds the bitrate-adaptive timeout math
   * ({@link TransportCore.firstHopTimeout}).
   */
  static MTU = 500;
  /**
   * The base per-hop timeout in seconds (`RNS.Reticulum.DEFAULT_PER_HOP_TIMEOUT`),
   * added on top of the bitrate-derived term in
   * {@link TransportCore.firstHopTimeout} / {@link TransportCore.establishmentTimeout}.
   */
  static DEFAULT_PER_HOP_TIMEOUT_SECS = 6;
  /**
   * The default interface gravity applied when an interface does not specify one
   * (`RNS.Interfaces.Interface.Interface.DEFAULT_GRAVITY`). Higher gravity =
   * preferred for paths when the same announce is heard on multiple interfaces.
   */
  static DEFAULT_GRAVITY = 0;
  /**
   * Minimum IFAC size in bytes (`RNS.Reticulum.IFAC_MIN_SIZE`). Re-exported
   * from {@link import("./ifac.js").IFAC_MIN_SIZE} for upstream API parity.
   */
  static IFAC_MIN_SIZE = IFAC_MIN_SIZE;
  /**
   * Fixed IFAC salt (`RNS.Reticulum.IFAC_SALT`). Re-exported from
   * {@link import("./ifac.js").IFAC_SALT} for upstream API parity.
   */
  static IFAC_SALT = IFAC_SALT;
  /**
   * Initializes the Reticulum engine.
   * @param {Object} config - Configuration options for the node.
   * @param {import("../storage/storage.js").StorageAdapter} [config.storageAdapter] - Interface for persisting identities and caches.
   * @param {import("./resource.js").Bzip2} [config.compressionProvider] - Engine for handling bz2 Resources (for example, for rngit).
   * @param {boolean} [config.useImplicitProof] - §6.5.2 PROOF form for opportunistic DATA. `true` (default, upstream) emits the 64-byte implicit body, and `false` emits the 96-byte explicit body.
   * @param {number} [config.defaultGravity] - Default interface gravity applied
   *   to any interface that does not specify one. A higher gravity is preferred
   *   for paths. Defaults to
   *   {@link Reticulum.DEFAULT_GRAVITY} (0).
   * @param {import("../interfaces/base.js").IngressControlConfig} [config.ingressControl] -
   *   Node-global ingress burst-control overrides applied to every interface
   *   at `addInterface` time (node-level `ic_*` options,
   *   since there is no per-interface form). Absent keys keep the defaults.
   *   Per-interface programmatic control (including `iface.ingressControl =
   *   false` to opt out) always remains available.
   * @param {boolean} [config.enableDiscovery] - When true, start an
   *   {@link InterfaceDiscovery} listener on the transport `"announce"` event
   *   so a leaf can discover connectable transport-node interfaces on the
   *   `rnstransport.discovery.interface` aspect.
   *   v1 is surface-only, so it does not auto-connect.
   * @param {Object} [config.discovery] - Extra options forwarded to the
   *   {@link InterfaceDiscovery} constructor when `enableDiscovery` is true
   *   (`requiredValue`, `discoverySources`, `networkIdentity`, `backboneSupport`).
   * @param {Object} [config.stamps] - RNS 1.6.0 network-stamp configuration,
   *   mirroring the Python reference's `[stamps]` config section. The knobs
   *   are process-wide (they map onto the Python `Transport` class
   *   attributes). Upstream rollout defaults: everything verified, nothing
   *   emitted, and nothing enforced in 1.6.0. Emission is on in 1.6.1, and enforcement
   *   on in 1.6.2.
   * @param {boolean} [config.stamps.enableStamping] - Turn on emission of
   *   destination announce stamps, path request stamps and link request
   *   stamps in one go (Python `enable_stamping = yes`).
   * @param {boolean} [config.stamps.enforceStamps] - Drop announces, path
   *   requests and link requests that fail their stamp requirements (Python
   *   `enforce_stamps = yes`).
   * @param {boolean} [config.stamps.stampDestinations] - Emit destination
   *   announce stamps (Python `stamp_destinations`).
   * @param {boolean} [config.stamps.stampPathRequests] - Emit path request
   *   stamps (Python `stamp_prs`).
   * @param {boolean} [config.stamps.alwaysStampLinkRequests] - Stamp link
   *   requests even when the destination announced no cost (Python
   *   `always_stamp_lrs`).
   * @param {number} [config.stamps.destinationCost] - Required announce
   *   stamp cost (Python `destination_cost`, default 23.5).
   * @param {number} [config.stamps.destinationValue] - Target announce
   *   stamp value (Python `destination_value`, default 25.0).
   * @param {number} [config.stamps.prCost] - Required path request stamp
   *   cost (Python `pr_cost`, default 15.8).
   * @param {number} [config.stamps.prValue] - Target path request stamp
   *   value (Python `pr_value`, default 15.8).
   * @param {number} [config.stamps.lrCost] - Required link request cost
   *   when a destination announced none (Python `lr_cost`, default 12.5).
   * @param {number | string} [config.logLevel] - Initial log threshold. Accepts
   *   a {@link LogLevel} value or a level name (`"DEBUG"`, `"NOTICE"`, and more).
   *   Takes precedence over the `RETICULUM_LOG_LEVEL` environment variable.
   *   See `src/utils/log.js`.
   */
  constructor(config = {}) {
    // Apply the requested log level before any subsystem logs, so the env var
    // default can be overridden per-instance by the embedding application.
    if (config.logLevel !== undefined && config.logLevel !== null) {
      setLogLevel(config.logLevel);
    }

    this.storage = config.storageAdapter || null;
    this.compressionProvider = config.compressionProvider || null;

    // §6.5.2: upstream defaults to `use_implicit_proof = True`, emitting the
    // 64-byte implicit PROOF form. Set `useImplicitProof: false` to emit the
    // 96-byte explicit form (packet_hash || signature).
    this.useImplicitProof = config.useImplicitProof ?? true;

    // §Interface gravity: the default weight applied to any interface that
    // doesn't specify its own.
    this.defaultGravity = config.defaultGravity ?? Reticulum.DEFAULT_GRAVITY;

    // Ingress-control overrides applied to every interface at `addInterface`
    // time (node-level `ic_*` defaults).
    /** @type {import("../interfaces/base.js").IngressControlConfig} */
    this.ingressControl = config.ingressControl ?? {};

    // RNS 1.6.0 network stamps ([stamps] config section parity). Knobs are
    // Python `Transport` class-attribute analogues — process-wide by design,
    // matching the reference's configuration file semantics.
    const stamps = config.stamps ?? {};
    if (stamps.enableStamping) {
      TransportCore.STAMP_DESTINATIONS = true;
      TransportCore.STAMP_PATH_REQUESTS = true;
      TransportCore.STAMP_LINK_REQUESTS = true;
    }
    if (stamps.enforceStamps) {
      TransportCore.STAMPS_ENFORCED = true;
      TransportCore.LR_STAMPS_ENFORCED = true;
    }
    if (stamps.stampDestinations) TransportCore.STAMP_DESTINATIONS = true;
    if (stamps.stampPathRequests) TransportCore.STAMP_PATH_REQUESTS = true;
    if (stamps.alwaysStampLinkRequests) {
      TransportCore.ALWAYS_STAMP_LINK_REQUESTS = true;
    }
    if (stamps.destinationCost !== undefined) {
      TransportCore.DESTINATION_COST = stamps.destinationCost;
    }
    if (stamps.destinationValue !== undefined) {
      TransportCore.DESTINATION_VALUE = stamps.destinationValue;
    }
    if (stamps.prCost !== undefined) TransportCore.PR_COST = stamps.prCost;
    if (stamps.prValue !== undefined) TransportCore.PR_VALUE = stamps.prValue;
    if (stamps.lrCost !== undefined) TransportCore.LR_COST = stamps.lrCost;

    // The internal router that handles Interface failover, KISS framing, and packet delivery
    this.transport = new TransportCore();

    /**
     * Module-instance identity of this copy of `@reticulum/core` (work doc
     * #37). Dependent packages (`@reticulum/lxmf`, `@reticulum/rfed`, ...)
     * compare it against their own `CORE_INSTANCE_TOKEN` import via
     * `warnIfFragmented` to detect a fragmented install (two physical core
     * copies in one process) at first boot.
     * @type {object}
     */
    this.coreInstanceToken = this.transport.caches.instanceToken;

    // Local registered endpoints (e.g., the Yjs sync endpoint, LXMF delivery)
    this.localDestinations = new Map();

    // --- Selective persistence (work doc #16) ---
    // Hydrate the peers/ratchets/paths we communicate with (or favorite) from
    // the storage adapter, and remember new ones going forward. No-op without
    // an adapter. Hydration is async and fire-and-forget (interfaces are
    // attached after construction); callers that need it complete can `await
    // rns.persistorLoadPromise`. On graceful shutdown, `await
    // rns.persistor.flush()` so the final debounced batch isn't lost.
    this.persistor = new Persistor({
      adapter: this.storage,
      routingTable: this.transport.routingTable,
      // Instance-scoped caches (work doc #37): the Persistor reads/writes the
      // transport's cache maps, not the deprecated class-level statics —
      // identical objects when the default aliasing is in effect, but correct
      // for embedders injecting a fresh IdentityCache for hard isolation.
      knownDestinations: this.transport.caches.knownDestinations,
      knownRatchets: this.transport.caches.knownRatchets,
    });
    this.transport.persistor = this.persistor;
    this.persistorLoadPromise = this.persistor.load();
    /** Whether {@link stop} has run. */
    this._stopped = false;

    // Interface discovery (work doc #17). Surface-only in v1: parses,
    // stamp-validates and surfaces `rnstransport.discovery.interface` announces
    // as `discovery.on("discovered", ...)`. `start()` is async (it precomputes
    // the aspect name-hash and hydrates from storage) so it is fire-and-forget
    // here; callers that need it ready can `await rns.discovery?.startPromise`.
    this.discovery = null;
    if (config.enableDiscovery) {
      this.discovery = new InterfaceDiscovery({
        transport: this.transport,
        storageAdapter: this.storage,
        ...config.discovery,
      });
      this.discovery.startPromise = this.discovery.start();
    }

    log("Reticulum", "Reticulum Engine initialized.");
  }

  /**
   * Attaches a physical or virtual network interface to the router.
   *
   * Connecting to a local shared instance is now the caller's job. Use the
   * `LocalClientInterface.connectToSharedInstance()` static factory (from
   * `@reticulum/node/src/interfaces/local_client.js`) and pass the resulting
   * interface here. Keeping shared-instance discovery out of the core keeps
   * `Reticulum` free of Node.js builtins and browser-safe.
   * @param {import("../interfaces/base.js").Interface} rnsInterface - An instantiated interface (TCP, WebSocket, RNode, shared-instance client, ...)
   * @param {boolean} isDefault - If true, unroutable packets fallback to this interface
   */
  addInterface(rnsInterface, isDefault = false) {
    // Apply the default gravity to interfaces that didn't specify one (the
    // reference implementations apply their default-gravity getter at
    // interface setup).
    if (rnsInterface.gravity == null) {
      rnsInterface.gravity = this.defaultGravity;
    }
    // Apply node-global ingress-control overrides to every interface
    // (the reference implementations apply the node-level `ic_*` defaults in
    // each interface's constructor; `addInterface` is our nearest equivalent
    // chokepoint).
    rnsInterface.applyIngressConfig?.(this.ingressControl);
    this.transport.addInterface(rnsInterface, isDefault);
    log("Reticulum", `[+] Interface attached: ${rnsInterface.name}`);
  }

  /**
   * Removes an interface and purges its routes from the TransportCore.
   * @param {import("../interfaces/base.js").Interface} rnsInterface - An instantiated interface (TCP, WebSocket, RNode)
   */
  removeInterface(rnsInterface) {
    this.transport.removeInterface(rnsInterface);
    log("Reticulum", `[-] Interface removed: ${rnsInterface.name}`);
  }

  /**
   * Binds an application-level Destination to the network.
   * When your web components spin up and instantiate a Yjs provider,
   * this is where they register their collaborative endpoints to receive traffic.
   * @param {import("../core/destination.js").Destination} destination
   */
  registerDestination(destination) {
    if (!destination.destinationHash) {
      throw new Error("Destination hash must be computed before registration.");
    }
    const hashHex = toHex(destination.destinationHash);

    if (this.localDestinations.has(hashHex)) {
      throw new Error(`Destination ${destination.name} is already registered.`);
    }

    // 1. Bind the destination to the transport layer so the router knows
    // to deliver incoming packets here instead of dropping/forwarding them.
    this.transport.bindLocalDestination(destination);

    // 2. Store locally for inbound routing
    this.localDestinations.set(hashHex, destination);

    // 3. Inject the compression provider if the destination needs to handle Resources
    // and log the app data if an identity is present.
    if (destination.identity) {
      const appData = new TextDecoder().decode(destination.identity.appData);
      log(
        "Reticulum",
        `[+] Destination registered: ${destination.name} (${appData})`,
      );
    } else {
      log("Reticulum", `[+] Destination registered: ${destination.name}`);
    }
  }

  /**
   * Removes a local destination, ceasing all incoming traffic to that application endpoint.
   * @param {import("../core/destination.js").Destination} destination
   */
  deregisterDestination(destination) {
    if (!destination.destinationHash) {
      throw new Error(
        "Destination hash must be computed before deregistration.",
      );
    }
    const hashHex = toHex(destination.destinationHash);
    this.localDestinations.delete(hashHex);
    this.transport.unbindLocalDestination(destination);
  }

  /**
   * Broadcasts a packet from a specific destination to the mesh.
   * @param {Packet} packet
   */
  broadcast(packet) {
    // The core acts as the mediator
    this.transport.broadcast(packet);
  }

  /**
   * The bitrate-adaptive proof timeout for a single hop toward the destination,
   * in seconds (`RNS.Reticulum.get_first_hop_timeout`). Delegates to
   * {@link TransportCore.firstHopTimeout}, and falls back to
   * {@link Reticulum.DEFAULT_PER_HOP_TIMEOUT_SECS} when no route / bitrate is known.
   * @param {Uint8Array} destinationHash
   * @returns {number} seconds
   */
  getFirstHopTimeout(destinationHash) {
    return this.transport.firstHopTimeout(destinationHash);
  }

  /**
   * The bitrate of the slowest currently-online interface, in bits/s, or
   * `null` when no online interface reports a usable bitrate.
   * Delegates to
   * {@link TransportCore.lowestInterfaceBitrate}. (The Python reference also
   * has a shared-instance RPC branch, but reticulum-js has no shared-instance
   * model yet, so only the local delegation is exposed.)
   * @returns {number|null}
   */
  getLowestInterfaceBitrate() {
    return this.transport.lowestInterfaceBitrate;
  }

  /**
   * A full round trip for an MTU on the slowest currently-online interface,
   * plus per-hop grace, in seconds (`RNS.Reticulum.get_medium_path_timeout`).
   * Delegates to {@link TransportCore.mediumPathTimeout} and returns `0` when no
   * online interface bitrate is known. (No shared-instance RPC branch, see
   * {@link getLowestInterfaceBitrate}.)
   * @returns {number} seconds
   */
  getMediumPathTimeout() {
    return this.transport.mediumPathTimeout();
  }

  /**
   * Waits for the Reticulum node to be ready.
   * Resolves when the initial persistence hydration has finished and any
   * background initialization (such as interface discovery) has completed.
   * @returns {Promise<void>}
   */
  async ready() {
    await this.persistorLoadPromise;
    if (this.discovery?.startPromise) {
      await this.discovery.startPromise;
    }
  }

  /**
   * Graceful shutdown: stops interface discovery, disconnects every attached
   * interface, and flushes the persistence layer so the final debounced batch
   * is not lost. A per-interface disconnect failure is logged and the rest
   * still proceed. Idempotent.
   *
   * Links and their channels are not torn down here (they are owned by the
   * application's destinations), and they terminate when their interfaces close.
   * @returns {Promise<void>}
   */
  async stop() {
    if (this._stopped) return;
    this._stopped = true;
    this.discovery?.stop();
    for (const iface of [...this.transport.interfaces]) {
      try {
        await iface.disconnect();
      } catch (e) {
        log(
          "Reticulum",
          `Interface ${iface.name} disconnect failed during stop: ${e}`,
          LogLevel.WARNING,
        );
      }
    }
    await this.persistor.flush();
  }
}
