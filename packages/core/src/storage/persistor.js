/**
 * @file persistor.js
 * @description Selective persistence coordinator (work doc #16).
 *
 * Owns the *policy* for what gets persisted across restarts: only destinations
 * we have actually communicated with ({@link Persistor#markContacted}) or
 * explicitly favorited ({@link Persistor#store}) are written. The in-memory
 * `knownDestinations` / `knownRatchets` / routing table are left untouched
 * (they cache everything heard, which routing still needs). Persistence is
 * purely additive and selective.
 *
 * Values are msgpack-encoded `Uint8Array`, and the {@link StorageAdapter} backend
 * stores them opaquely. Each identity record encodes as the 4-element msgpack
 * array `[timestamp, packet_hash, public_key, app_data]`, the same layout as
 * microReticulum's `Persistence::IdentityEntry` codec.
 *
 * Mined destination announce stamps (RNS 1.6.0) are also persisted here, but
 * not via the debounced peer flow: they are written eagerly by
 * {@link Persistor#storeDestinationStamp} the moment a destination mines one
 * (Python `store_destination_stamp` keeps them under `storage/stamps/`), and
 * loaded back with full re-validation by {@link Persistor#loadDestinationStamp}
 * before any regeneration. They are not secret, so they ride the namespaced
 * KV rather than the owner-only secret slots.
 */

import { Destination } from "../core/destination.js";
import { Identity } from "../core/identity.js";
import { bytesEqual, toHex } from "../utils/encoding.js";
import { LogLevel, log } from "../utils/log.js";
import { MicroMsgPack } from "../utils/msgpack.js";
import { STAMP_LENGTH, stampValid, stampValue } from "../utils/stamps.js";
import { StorageNamespace } from "./storage.js";

/**
 * Coerces a msgpack-decoded value back to a pristine Uint8Array copy.
 * @param {any} v
 * @returns {Uint8Array}
 */
function toU8(v) {
  return v instanceof Uint8Array ? v : new Uint8Array(v ?? []);
}

// --- (de)serializers: core owns msgpack; the adapter stores opaque bytes ------

/**
 * Encodes a {@link KnownDestination} as the 4-element msgpack array
 * `[timestamp, packetHash, publicKey, appData]`.
 * @param {import("../core/destination.js").KnownDestination} entry
 * @returns {Uint8Array}
 */
function encodeIdentityEntry(entry) {
  return MicroMsgPack.encode([
    entry.timestamp,
    toU8(entry.packetHash),
    toU8(entry.publicKey),
    entry.appData ? toU8(entry.appData) : null,
  ]);
}

/**
 * @param {Uint8Array} bytes
 * @returns {import("../core/destination.js").KnownDestination}
 * @throws when the bytes do not decode to at least a 4-element array (so
 *   {@link Persistor#load} can skip corrupt records). A trailing fifth
 *   element (the Python reference's per-entry last-use timestamp) is ignored
 *   if present.
 */
function decodeIdentityEntry(bytes) {
  const e = MicroMsgPack.decode(bytes);
  if (!Array.isArray(e) || e.length < 4)
    throw new Error("identity entry is not a record array");
  return {
    timestamp: typeof e[0] === "number" ? e[0] : 0,
    packetHash: toU8(e[1]),
    publicKey: toU8(e[2]),
    appData: e[3] ? toU8(e[3]) : null,
  };
}

/**
 * @param {{ratchet: Uint8Array, received: number}} entry
 * @returns {Uint8Array}
 */
function encodeRatchet(entry) {
  return MicroMsgPack.encode({
    ratchet: toU8(entry.ratchet),
    received: entry.received,
  });
}

/**
 * @param {Uint8Array} bytes
 * @returns {{ratchet: Uint8Array, received: number}}
 * @throws when the bytes do not decode to `{ratchet, received}` (so
 *   {@link Persistor#load} can skip corrupt records).
 */
function decodeRatchet(bytes) {
  const e = MicroMsgPack.decode(bytes);
  if (!e || !(e.ratchet instanceof Uint8Array)) {
    throw new Error("ratchet entry is not {ratchet, received}");
  }
  return {
    ratchet: toU8(e.ratchet),
    received: typeof e.received === "number" ? e.received : 0,
  };
}

/**
 * On-disk record version for persisted destination stamps (Python
 * `Stamps.STAMP_FILE_VERSION`). Records written by another version are
 * ignored, so a future format change regenerates instead of mis-loading.
 * @type {number}
 */
const STAMP_FILE_VERSION = 1;

/**
 * Encodes a destination stamp entry as the msgpack map Python's
 * `store_destination_stamp` writes: `{v, stamp, value, generated}`.
 * @param {{stamp: Uint8Array, value: number, generated: number}} entry
 * @returns {Uint8Array}
 */
function encodeStampEntry(entry) {
  return MicroMsgPack.encode({
    v: STAMP_FILE_VERSION,
    stamp: toU8(entry.stamp),
    value: entry.value,
    generated: entry.generated,
  });
}

/**
 * @param {Uint8Array} bytes
 * @returns {{stamp: Uint8Array, value: number, generated: number}}
 * @throws when the bytes do not decode to a versioned `{v, stamp}` map with
 *   a {@link STAMP_LENGTH}-byte stamp (so {@link Persistor#loadDestinationStamp}
 *   can treat the record as absent and regenerate).
 */
function decodeStampEntry(bytes) {
  const e = MicroMsgPack.decode(bytes);
  if (!e || e.v !== STAMP_FILE_VERSION || !(e.stamp instanceof Uint8Array)) {
    throw new Error("stamp entry is not a versioned {v, stamp, value} map");
  }
  const stamp = toU8(e.stamp);
  if (stamp.length !== STAMP_LENGTH) {
    throw new Error(`stamp entry has invalid length ${stamp.length}`);
  }
  return {
    stamp,
    value: typeof e.value === "number" ? e.value : 0,
    generated: typeof e.generated === "number" ? e.generated : 0,
  };
}

/**
 * The serializable fields of a routing-table entry. The live `interface`
 * reference is not serializable and is dropped on encode. Its `name` is kept
 * as `interfaceName` so {@link RoutingTable#getRoute} can re-associate the
 * correct medium after a restart.
 *
 * @typedef {Object} PersistableRoute
 * @property {Uint8Array} nextHop
 * @property {number} hops
 * @property {number} timestamp
 * @property {number} expires
 * @property {Uint8Array[]} [randomBlobs]
 * @property {string|null} [interfaceName] Name of the learning interface.
 * @property {{ name?: string } | null} [interface] Live interface reference, not
 *   serialized, since `encodeRoute` reads only its `name` as a fallback for
 *   {@link interfaceName} (routes added via `addOrUpdateRoute` set
 *   `interfaceName` directly).
 */

/**
 * @param {PersistableRoute} route
 * @returns {Uint8Array}
 */
function encodeRoute(route) {
  return MicroMsgPack.encode([
    toU8(route.nextHop),
    route.hops,
    route.timestamp,
    route.expires,
    (route.randomBlobs ?? []).map(toU8),
    route.interfaceName ?? route.interface?.name ?? null,
  ]);
}

/**
 * @param {Uint8Array} bytes
 * @returns {PersistableRoute & { interface: null }} route with `interface: null`
 *   and `interfaceName` populated, and the live Interface reference is re-associated
 *   by {@link RoutingTable#getRoute} on first access via the transport's
 *   interface resolver.
 * @throws when the bytes do not decode to a tuple.
 */
function decodeRoute(bytes) {
  const e = MicroMsgPack.decode(bytes);
  if (!Array.isArray(e) || e.length < 4)
    throw new Error("path entry is not a tuple");
  return {
    interface: null,
    interfaceName: typeof e[5] === "string" ? e[5] : null,
    nextHop: toU8(e[0]),
    hops: e[1],
    timestamp: e[2],
    expires: e[3],
    randomBlobs: Array.isArray(e[4]) ? e[4].map(toU8) : [],
  };
}

/**
 * A parsed announce, sufficient to persist a peer out-of-band.
 *
 * Accepts a transport `announce` event's `detail` object directly (the shape
 * dispatched by `TransportCore._handleAnnounce`).
 *
 * @typedef {Object} StorableAnnounce
 * @property {Uint8Array} [destinationHash] Destination hash, and it overrides the
 *   positional argument to {@link Persistor#store} when present.
 * @property {Identity} identity Identity carrying the public key to persist.
 * @property {Uint8Array|null} [appData] App-specific metadata from the announce.
 * @property {Uint8Array|null} [ratchet] 32-byte ratchet X25519 pub, if present.
 * @property {Uint8Array} [packetHash] Announce packet hash, derived from
 *   `packet` when absent, else the public-key hash.
 * @property {{ getHash(): Promise<Uint8Array> }} [packet] The announce Packet.
 */

/**
 * @typedef {Object} PersistorOptions
 * @property {import("./storage.js").StorageAdapter|null} [adapter] Backend, or
 *   null to disable persistence (all methods become no-ops).
 * @property {Map<string, import("../core/destination.js").KnownDestination>} [knownDestinations] The
 *   transport instance's identity cache map. Must be the same map the owning
 *   `TransportCore` uses (`rns.transport.caches.knownDestinations`) so the
 *   Persistor observes what the transport writes (work doc #37).
 * @property {Map<string, {ratchet: Uint8Array, received: number}>} [knownRatchets] The
 *   transport instance's ratchet cache map (same aliasing requirement).
 * @property {{ routes: Map<string, any> }} [routingTable] Transport path table,
 *   and its `routes` map is read/written directly.
 * @property {number} [debounceMs] Coalesce window for writes triggered by
 *   {@link Persistor#markContacted}. Defaults to 3000, and `<= 0` disables
 *   auto-flush (the caller drives {@link Persistor#flush}).
 */

/**
 * Coordinates selective persistence of learned peers, ratchet rings and path
 * entries across restarts.
 */
export class Persistor {
  /**
   * @param {PersistorOptions} [options]
   */
  constructor({
    adapter,
    knownDestinations,
    knownRatchets,
    routingTable,
    debounceMs = 3000,
  } = {}) {
    this.adapter = adapter ?? null;
    // Work doc #37: the transport owns the caches — the Persistor must be
    // wired to the same maps the owning `TransportCore` uses
    // (`rns.transport.caches.*`), so what it persists is what the transport
    // learned. There is no default: constructing a bare Persistor without
    // maps would silently persist nothing.
    if (!knownDestinations || !knownRatchets) {
      throw new Error(
        "Persistor requires the owning transport's cache maps " +
          "(knownDestinations/knownRatchets, e.g. rns.transport.caches) — " +
          "there is no default shared state (work doc #37)",
      );
    }
    this.knownDestinations = knownDestinations;
    this.knownRatchets = knownRatchets;
    this.routingTable = routingTable ?? null;
    this.debounceMs = debounceMs;
    /**
     * Hex destination hashes slated for persistence: communicated-with, or
     * explicitly favorited.
     * @type {Set<string>}
     */
    this.persistedDestinations = new Set();
    /** @type {ReturnType<typeof setTimeout> | null} */
    this._flushTimer = null;
    /** @type {Promise<void> | null} */
    this.loadPromise = null;
    /** @type {boolean} */
    this.loaded = false;
  }

  /**
   * Returns the adapter only when it implements the full KV interface (#16),
   * else null. Used to narrow `this.adapter` (which may be null or a
   * legacy identity-only adapter) for the type checker.
   * @returns {import("./storage.js").StorageAdapter|null}
   * @private
   */
  _kvAdapter() {
    const a = this.adapter;
    if (
      a &&
      typeof a.get === "function" &&
      typeof a.set === "function" &&
      typeof a.delete === "function" &&
      typeof a.keys === "function"
    ) {
      return a;
    }
    return null;
  }

  /** True when a backend exposing the KV interface is configured. */
  get enabled() {
    return this._kvAdapter() !== null;
  }

  /**
   * Coerces a destination hash (bytes or hex) to its hex string key.
   * @param {Uint8Array|string} destinationHash
   * @returns {string}
   * @private
   */
  _hex(destinationHash) {
    return typeof destinationHash === "string"
      ? destinationHash
      : toHex(destinationHash);
  }

  /**
   * Marks a destination as communicated-with and schedules a debounced flush.
   * Called by the transport layer at real send/receive points.
   * @param {Uint8Array|string} destinationHash
   * @returns {void}
   */
  markContacted(destinationHash) {
    if (!this.enabled) return;
    const hex = this._hex(destinationHash);
    if (!this.persistedDestinations.has(hex)) {
      this.persistedDestinations.add(hex);
      log(
        "Persistor",
        `Scheduling persistence for contacted destination ${hex}`,
        LogLevel.DEBUG,
      );
    }
    this._scheduleFlush();
  }

  /**
   * Explicitly persists a destination (for example a favorited contact), regardless of
   * whether we have communicated with it.
   *
   * If the destination has already been learned from a heard announce, its
   * current identity/ratchet/path state is written immediately. To persist a
   * peer that has not been learned yet, or to refresh from a specific announce,
   * pass `announce`. It accepts a transport `announce` event's `detail`
   * object directly (see {@link StorableAnnounce}).
   *
   * Flushes immediately so the favorite survives an ungraceful crash.
   * @param {Uint8Array|string} destinationHash
   * @param {{ announce?: StorableAnnounce }} [options]
   * @returns {Promise<void>}
   */
  async store(destinationHash, { announce } = {}) {
    if (!this.enabled) return;
    const hex = this._hex(destinationHash);
    if (announce) {
      await this._ingestAnnounce(hex, announce);
    }
    this.persistedDestinations.add(hex);
    await this.flush();
  }

  /**
   * Writes an announce's identity/app_data/ratchet into the in-memory maps (the
   * injected ones, so tests stay isolated) so the next flush persists them.
   * Mirrors `TransportCore._handleAnnounce` step 6 for the client-driven path.
   * @param {string} hex
   * @param {StorableAnnounce} announce
   * @returns {Promise<void>}
   * @private
   */
  async _ingestAnnounce(hex, announce) {
    const publicKey = announce.identity?.publicKey;
    if (!publicKey) return;
    let packetHash = announce.packetHash;
    if (
      !packetHash &&
      announce.packet &&
      typeof announce.packet.getHash === "function"
    ) {
      packetHash = await announce.packet.getHash();
    }
    if (!packetHash) {
      packetHash = await Identity.fullHash(publicKey);
    }
    const appData = announce.appData ?? announce.identity?.appData ?? null;
    this.knownDestinations.set(hex, {
      timestamp: Date.now() / 1000,
      packetHash: toU8(packetHash),
      publicKey: toU8(publicKey),
      appData: appData ? toU8(appData) : null,
    });
    if (announce.ratchet && announce.ratchet.length > 0) {
      const copy = toU8(announce.ratchet);
      const existing = this.knownRatchets.get(hex);
      if (!existing || !bytesEqual(existing.ratchet, copy)) {
        this.knownRatchets.set(hex, { ratchet: copy, received: Date.now() });
      }
    }
  }

  /**
   * Loads the persisted one-shot destination announce stamp for a
   * destination, mirroring `Stamps.load_destination_stamp`. The record is
   * fully re-validated on load: record version, stamp length, recomputed
   * fractional value ({@link stampValue}) and {@link stampValid} against
   * `requiredValue`. A record mined below the current requirement (for example the
   * operator raised the emission target) regenerates, and never loads.
   *
   * @param {Uint8Array|string} destinationHash
   * @param {Uint8Array} material The stamp's identifying material
   *   (`Destination.stampMaterial()`), and the proof hashes `material ‖ stamp`.
   * @param {number} requiredValue Minimum acceptable fractional value, the
   *   destination's emission target (Python passes `Destination.target_value`).
   * @returns {Promise<[Uint8Array, number]|null>} `[stamp, value]`, or null
   *   when disabled, absent, unreadable, foreign-versioned or below the
   *   requirement.
   */
  async loadDestinationStamp(destinationHash, material, requiredValue) {
    const adapter = this._kvAdapter();
    if (!adapter) return null;
    let bytes;
    try {
      bytes = await adapter.get(
        StorageNamespace.STAMPS,
        this._hex(destinationHash),
      );
    } catch (e) {
      log(
        "Persistor",
        `Failed to read persisted destination stamp: ${e}`,
        LogLevel.WARNING,
      );
      return null;
    }
    if (!bytes) return null;
    let entry;
    try {
      entry = decodeStampEntry(bytes);
    } catch (e) {
      log(
        "Persistor",
        `Ignoring unreadable persisted destination stamp: ${e}`,
        LogLevel.DEBUG,
      );
      return null;
    }
    const value = await stampValue(material, entry.stamp);
    if (!(await stampValid(entry.stamp, requiredValue, material))) {
      log(
        "Persistor",
        `Stored destination stamp value ${value} is below required ${requiredValue}; regenerating`,
        LogLevel.DEBUG,
      );
      return null;
    }
    return [entry.stamp, value];
  }

  /**
   * Persists a freshly mined destination announce stamp (Python
   * `store_destination_stamp`). Stamps are one-shot per destination forever,
   * so the write converts "mine on every boot" into "slow first boot, free
   * after". Written immediately (not debounced) so an ungraceful crash
   * cannot lose the just-mined proof-of-work. Failures are logged and
   * swallowed. The in-memory stamp still works, and only restart tolerance is
   * lost.
   *
   * @param {Uint8Array|string} destinationHash
   * @param {Uint8Array} stamp
   * @param {number} value The stamp's fractional value (`stampValue`).
   * @returns {Promise<void>}
   */
  async storeDestinationStamp(destinationHash, stamp, value) {
    const adapter = this._kvAdapter();
    if (!adapter) return;
    try {
      await adapter.set(
        StorageNamespace.STAMPS,
        this._hex(destinationHash),
        encodeStampEntry({ stamp, value, generated: Date.now() / 1000 }),
      );
    } catch (e) {
      log(
        "Persistor",
        `Failed to persist destination stamp: ${e}`,
        LogLevel.WARNING,
      );
    }
  }

  /**
   * Schedules a debounced flush. No-op when auto-flush is disabled.
   * @returns {void}
   * @private
   */
  _scheduleFlush() {
    if (this.debounceMs <= 0) return;
    if (this._flushTimer) return;
    this._flushTimer = setTimeout(() => {
      this._flushTimer = null;
      this.flush().catch((e) =>
        log("Persistor", `Debounced flush failed: ${e}`, LogLevel.WARNING),
      );
    }, this.debounceMs);
  }

  /**
   * Writes every persisted destination's identity, ratchet ring and path entry
   * to the adapter now, cancelling any pending debounced flush. No-op when
   * disabled.
   * @returns {Promise<void>}
   */
  async flush() {
    const adapter = this._kvAdapter();
    if (!adapter) return;
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    let written = 0;
    for (const hex of this.persistedDestinations) {
      const entry = this.knownDestinations.get(hex);
      if (entry) {
        await adapter.set(
          StorageNamespace.IDENTITIES,
          hex,
          encodeIdentityEntry(entry),
        );
        written++;
      }
      const ratchet = this.knownRatchets.get(hex);
      if (ratchet) {
        await adapter.set(
          StorageNamespace.RATCHETS,
          hex,
          encodeRatchet(ratchet),
        );
      }
      if (this.routingTable) {
        const route = this.routingTable.routes.get(hex);
        if (route) {
          await adapter.set(StorageNamespace.PATHS, hex, encodeRoute(route));
        }
      }
    }
    if (written > 0) {
      log(
        "Persistor",
        `Flushed ${written} contacted/favorited destination(s) to storage.`,
        LogLevel.DEBUG,
      );
    }
  }

  /**
   * Hydrates the in-memory maps from the adapter and rebuilds the persisted
   * set. Call once at startup. Corrupt records are skipped with a warning.
   * @returns {Promise<void>}
   */
  async load() {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const adapter = this._kvAdapter();
      if (!adapter) {
        this.loaded = true;
        return;
      }
      await this._loadNamespace(
        adapter,
        StorageNamespace.IDENTITIES,
        this.knownDestinations,
        decodeIdentityEntry,
      );
      await this._loadNamespace(
        adapter,
        StorageNamespace.RATCHETS,
        this.knownRatchets,
        decodeRatchet,
      );
      if (this.routingTable) {
        await this._loadNamespace(
          adapter,
          StorageNamespace.PATHS,
          this.routingTable.routes,
          decodeRoute,
        );
      }
      // Drop peer ratchets that expired while offline or whose destination was
      // forgotten (mirrors RNS.Identity._clean_ratchets).
      Destination.cleanKnownRatchets(
        this.knownRatchets,
        this.knownDestinations,
      );
      this.loaded = true;
      log(
        "Persistor",
        `Loaded ${this.persistedDestinations.size} persisted destination(s).`,
        LogLevel.DEBUG,
      );
    })();
    return this.loadPromise;
  }

  /**
   * Loads one namespace into a map, registering each key as persisted.
   * @param {import("./storage.js").StorageAdapter} adapter
   * @param {string} namespace
   * @param {Map<string, any>} into
   * @param {(bytes: Uint8Array) => any} decode
   * @returns {Promise<void>}
   * @private
   */
  async _loadNamespace(adapter, namespace, into, decode) {
    const keys = await adapter.keys(namespace);
    for (const key of keys) {
      const bytes = await adapter.get(namespace, key);
      if (!bytes) continue;
      try {
        into.set(key, decode(bytes));
        this.persistedDestinations.add(key);
      } catch (e) {
        log(
          "Persistor",
          `Skipping corrupt ${namespace} record ${key}: ${e}`,
          LogLevel.WARNING,
        );
      }
    }
  }
}
