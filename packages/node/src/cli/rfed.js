#!/usr/bin/env node
/**
 * @file rfed.js
 * @description CLI runner for the Node.js rfed (Reticulum Federation) node
 *   (work doc #25) and, optionally, an LXMF propagation node (work doc #27).
 *
 * Boots a `Reticulum` instance with a mesh interface, loads (or creates) the
 * node identity, and runs one or both roles sharing that instance + identity:
 *
 *   - **rfed node** (the default, with `--no-rfed` to disable): hydrates the three rfed
 *     stores from disk and runs an {@link RFedNode} (RFed standard, version 3)
 *     with periodic maintenance and persistence. Node peer sync (RFed §9) and
 *     the transition support (§11) are not wired here yet.
 *   - **LXMF propagation node** (`--lxmf-propagation`): an `lxmd`-like
 *     propagation node with disk-persisted message store, optional static
 *     peers, and autopeering.
 *
 * State survives restarts.
 *
 * Usage:
 *   node packages/node/src/cli/rfed.js [options]
 *
 * Options:
 *   --rfed-dir <path>          store directory (rfed + LXMF). Default ./rfed-data
 *   --rns-dir <path>           Reticulum storage dir (identity/paths). Default ./reticulum
 *   --name <name>              rfed.link announce display name (§10). Default "rfed"
 *   --stamp-cost <bits>        the default tier's cost of a post (§10, where 0 asks no stamp
 *                              until the operator sets one). Default 0
 *   --stamp-flex <bits>        downward cost tolerance (§10). Default 3
 *   --interface <shared|auto|tcp>   mesh interface. Default "shared"
 *   --sync-interval <sec>      LXMF propagation peer-sync period. Default 300
 *   --maintenance-interval <sec>    maintenance + persist period. Default 3600
 *   --announce-interval-min <m>  minutes between rfed.link announces (§2: 360)
 *   --no-announce-at-start     do not announce rfed.link at start (§10)
 *
 * LXMF propagation node (optional, --lxmf-propagation):
 *   --lxmf-propagation         also run an LXMF propagation node (lxmd-like)
 *   --no-rfed                  disable the rfed node (run LXMF propagation only)
 *   --lxmf-name <name>         propagation node display name
 *   --lxmf-stamp-cost <bits>   propagation stamp cost. Default 8
 *   --lxmf-peering-cost <bits> peering cost advertised to peers. Default 18
 *   --propagation-peer <hex>   static lxmf.propagation peer to sync with (repeatable)
 *   --autopeer                 auto-peer with discovered propagation nodes
 *   --autopeer-max-cost <bits> max advertised peering cost to auto-peer at. Default 18
 *   --lxmf-message-ttl-days <n>  prune stored LXMF messages older than this (default: none)
 *
 * Storage limits (per-role unless noted):
 *   --storage-limit-mb <n>     byte cap for BOTH rfed items and LXMF messages. Default 500
 *
 * Environment (tcp interface only): RNS_HOST (default 127.0.0.1), RNS_PORT (42424)
 *
 * Signals: SIGINT/SIGTERM flush stores to disk and exit.
 */
import { parseArgs } from "node:util";
import { fromHex, Identity, Reticulum, toHex } from "@reticulum/core";
import { LXMRouter } from "@reticulum/lxmf";
import { RFedNode } from "@reticulum/rfed";
import {
  AutoInterface,
  FileStorageAdapter,
  LocalClientInterface,
  TCPClientInterface,
} from "../index.js";
import { loadLXMFStore, saveLXMFStore } from "../storage/lxmf.js";
import { loadRFedStores, saveRFedStores } from "../storage/rfed.js";
import { nodeStamper, stopNodeStamper } from "../utils/stamper.js";

const MAINTENANCE_INTERVAL_DEFAULT = 3600;
const SYNC_INTERVAL_DEFAULT = 300;

/**
 * Boots and runs the configured role(s) until interrupted.
 * @returns {Promise<void>}
 */
async function main() {
  const { values } = parseArgs({
    options: {
      "rfed-dir": { type: "string", default: "./rfed-data" },
      "rns-dir": { type: "string", default: "./reticulum" },
      name: { type: "string", default: "rfed" },
      "stamp-cost": { type: "string", default: "0" },
      "stamp-flex": { type: "string", default: "3" },
      interface: { type: "string", default: "shared" },
      "sync-interval": {
        type: "string",
        default: String(SYNC_INTERVAL_DEFAULT),
      },
      "maintenance-interval": {
        type: "string",
        default: String(MAINTENANCE_INTERVAL_DEFAULT),
      },
      "announce-interval-min": { type: "string", default: "360" },
      "no-announce-at-start": { type: "boolean", default: false },
      // ── LXMF propagation node (optional) ──
      "lxmf-propagation": { type: "boolean", default: false },
      "no-rfed": { type: "boolean", default: false },
      "lxmf-name": { type: "string" },
      "lxmf-stamp-cost": { type: "string", default: "8" },
      "lxmf-peering-cost": { type: "string", default: "18" },
      "propagation-peer": { type: "string", multiple: true, default: [] },
      autopeer: { type: "boolean", default: false },
      "autopeer-max-cost": { type: "string", default: "18" },
      "lxmf-message-ttl-days": { type: "string" },
      // ── Storage limits ──
      "storage-limit-mb": { type: "string" },
    },
  });

  const rfedDir = values["rfed-dir"];
  const stampCost = Number.parseInt(values["stamp-cost"], 10) || 0;
  const stampFlex = Number.parseInt(values["stamp-flex"], 10) || 3;
  const maintenanceInterval =
    Number.parseInt(values["maintenance-interval"], 10) ||
    MAINTENANCE_INTERVAL_DEFAULT;
  const syncInterval =
    Number.parseInt(values["sync-interval"], 10) || SYNC_INTERVAL_DEFAULT;
  const announceIntervalMin =
    Number.parseInt(values["announce-interval-min"], 10) || 360;
  const announceAtStart = !values["no-announce-at-start"];
  const iface = values.interface;

  // ── Role selection + limits ──────────────────────────────────────────
  const enableRfed = !values["no-rfed"];
  const enableLxmf = !!values["lxmf-propagation"];
  if (!enableRfed && !enableLxmf) {
    console.error("Nothing to run: both --no-rfed and no --lxmf-propagation.");
    process.exit(1);
  }
  /** @type {string[]} */
  const propagationPeers = values["propagation-peer"] ?? [];
  const lxmfStampCost = Number.parseInt(values["lxmf-stamp-cost"], 10) || 0;
  const lxmfPeeringCost = Number.parseInt(values["lxmf-peering-cost"], 10) || 0;
  const autopeerMaxCost = Number.parseInt(values["autopeer-max-cost"], 10) || 0;
  // Shared byte cap (MB → bytes) for rfed blobs + LXMF messages. Defaults
  // to 500 MB, matching Python lxmd's default message_storage_limit — the
  // stores live in RAM, so an uncapped store grows until the process OOMs.
  const storageLimitBytes = values["storage-limit-mb"]
    ? Number.parseInt(values["storage-limit-mb"], 10) * 1000 * 1000
    : 500 * 1000 * 1000;
  const lxmfMessageTtlSecs = values["lxmf-message-ttl-days"]
    ? Number.parseInt(values["lxmf-message-ttl-days"], 10) * 24 * 3600
    : null;

  console.log(
    `rfed runner — store: ${rfedDir}, interface: ${iface}` +
      (enableLxmf ? " (+ LXMF propagation)" : ""),
  );

  // ── Reticulum core + mesh interface (shared by both roles) ───────────
  const rns = new Reticulum({
    storageAdapter: new FileStorageAdapter(values["rns-dir"]),
  });

  const attachedInterface = await attachInterface(rns, iface);
  if (attachedInterface) {
    console.log(`Mesh interface: ${attachedInterface}`);
  } else {
    console.warn(
      "No mesh interface attached — the node is reachable only locally.",
    );
  }

  // ── Node identity (persistent, shared by both roles) ─────────────────
  const identity = await Identity.loadOrGenerate(rns.storage);
  console.log(`Node identity: ${toHex(identity.identityHash)}`);

  // ── rfed node (default on) ───────────────────────────────────────────
  /** @type {RFedNode|null} */
  let node = null;
  if (enableRfed) {
    const stores = await loadRFedStores(rfedDir, {
      storageLimitBytes: storageLimitBytes ?? undefined,
    });
    console.log(
      `Loaded rfed stores: ${stores.itemStore.size} item(s), ` +
        `${stores.subscriptions.exportRecords().length} subscription(s), ` +
        `${stores.deferred.total} deferred.`,
    );
    node = new RFedNode({
      identity,
      rns,
      stores,
      config: {
        name: values.name,
        stampCost,
        stampFlexibility: stampFlex,
        announceIntervalMinutes: announceIntervalMin,
        announceAtStart,
        // Fast node:crypto stamp engine (work doc #45): workblock builds and
        // stamp searches run in a worker thread instead of blocking the event
        // loop — essential for nodes with busy stamp traffic.
        stampEngine: nodeStamper,
        storageLimitBytes: storageLimitBytes ?? undefined,
      },
    });
    await node.start();
    console.log(
      `rfed.link up — ${toHex(node.nodeHash ?? new Uint8Array())} ` +
        `(stamp cost ${stampCost || "none"}, flex ${stampFlex}, ` +
        `announce every ${announceIntervalMin} min)`,
    );
  }

  // ── LXMF propagation node (optional) ─────────────────────────────────
  /** @type {LXMRouter|null} */
  let lxmfRouter = null;
  if (enableLxmf) {
    lxmfRouter = new LXMRouter(identity, /** @type {any} */ (rns), {
      stampEngine: nodeStamper,
    });
    await lxmfRouter.init();
    const lxmfStore = await loadLXMFStore(rfedDir, {
      storageLimitBytes,
      messageTtlSecs: lxmfMessageTtlSecs,
    });
    const pn = await lxmfRouter.enablePropagation({
      stampCost: lxmfStampCost,
      name: values["lxmf-name"] ?? values.name,
      peeringCost: lxmfPeeringCost,
      storageLimitBytes,
      messageTtlSecs: lxmfMessageTtlSecs,
      store: lxmfStore,
    });
    if (values.autopeer) lxmfRouter.enableAutopeer(autopeerMaxCost);
    await lxmfRouter.announcePropagationNode();
    console.log(
      `lxmf.propagation up — ${pn.store.size} stored message(s)` +
        (values.autopeer ? " (autopeer on)" : ""),
    );
    for (const peerHex of propagationPeers) {
      rns.transport.requestPath(fromHex(peerHex));
    }
  }

  // ── Periodic: maintenance + persist (per role) ───────────────────────
  const persist = async () => {
    try {
      if (node) {
        const counts = node.tickMaintenance();
        await saveRFedStores(rfedDir, {
          itemStore: node.itemStore,
          subscriptions: node.subscriptions,
          deferred: node.deferred,
        });
        if (
          counts.subscriptionsExpired ||
          counts.deferredExpired ||
          counts.itemsExpired
        ) {
          console.log(
            `rfed maintenance: expired ${counts.subscriptionsExpired} subscription(s), ` +
              `${counts.deferredExpired} deferred, ${counts.itemsExpired} item(s); persisted.`,
          );
        }
      }
      if (lxmfRouter?.propagationNode) {
        const { aged } = lxmfRouter.propagationNode.tickMaintenance();
        await saveLXMFStore(rfedDir, lxmfRouter.propagationNode.store);
        if (aged > 0) {
          console.log(`lxmf maintenance: pruned ${aged} aged message(s).`);
        }
      }
    } catch (err) {
      console.error(`maintenance/persist failed: ${String(err)}`);
    }
  };
  const maintenanceTimer = setInterval(persist, maintenanceInterval * 1000);

  // ── Periodic: LXMF propagation peer sync ─────────────────────────────
  let lxmfSyncTimer = null;
  if (lxmfRouter && propagationPeers.length > 0) {
    const lxmfSyncOnce = async () => {
      try {
        await lxmfRouter.syncPeers();
      } catch (err) {
        console.warn(`lxmf sync failed: ${String(err)}`);
      }
    };
    lxmfSyncTimer = setInterval(lxmfSyncOnce, syncInterval * 1000);
    setTimeout(lxmfSyncOnce, 5000);
  }

  // ── Shutdown ─────────────────────────────────────────────────────────
  let shuttingDown = false;
  /** @param {string} sig */
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${sig} received — flushing stores and shutting down…`);
    clearInterval(maintenanceTimer);
    if (lxmfSyncTimer) clearInterval(lxmfSyncTimer);
    try {
      if (node) {
        node.stop();
        await saveRFedStores(rfedDir, {
          itemStore: node.itemStore,
          subscriptions: node.subscriptions,
          deferred: node.deferred,
        });
      }
      if (lxmfRouter?.propagationNode) {
        await saveLXMFStore(rfedDir, lxmfRouter.propagationNode.store);
      }
    } catch (err) {
      console.error(`flush failed: ${String(err)}`);
    }
    await stopNodeStamper();
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  console.log("Running. (Ctrl+C to stop)\n");
}

/**
 * Attaches the requested mesh interface to `rns`.
 *
 * @param {Reticulum} rns
 * @param {string} kind - "shared" | "auto" | "tcp"
 * @returns {Promise<string|null>} a human-readable label, or null if nothing attached.
 */
async function attachInterface(rns, kind) {
  if (kind === "auto") {
    const auto = new AutoInterface({ name: "auto" });
    await auto.connect();
    rns.addInterface(/** @type {any} */ (auto), true);
    return "AutoInterface";
  }
  if (kind === "tcp") {
    const tcp = new TCPClientInterface({
      host: process.env.RNS_HOST ?? "127.0.0.1",
      port: Number(process.env.RNS_PORT ?? 42424),
    });
    await tcp.connect();
    rns.addInterface(/** @type {any} */ (tcp), true);
    return `TCP ${tcp.host}:${tcp.port}`;
  }
  // "shared" (default): prefer the local shared rnsd instance; fall back to auto.
  const shared = await LocalClientInterface.connectToSharedInstance();
  if (shared) {
    rns.addInterface(/** @type {any} */ (shared), true);
    return "shared rnsd instance";
  }
  const auto = new AutoInterface({ name: "auto" });
  await auto.connect();
  rns.addInterface(/** @type {any} */ (auto), true);
  return "AutoInterface (shared instance unavailable)";
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
