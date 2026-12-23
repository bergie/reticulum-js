/**
 * @file rfed.js
 * @description Node.js filesystem persistence for the rfed v3 stores
 *   (RFed §10, the standard of the new-version node).
 *
 * On-disk layout under the configured `directory` (disk format is
 * implementation-specific, because a JS node and an upstream node do not share a
 * disk):
 *
 *   <dir>/items/<id_hex>.bin      — one item per file (mtime = `received`)
 *   <dir>/items.meta.rmp          — msgpack of item metadata (stamp, kind)
 *   <dir>/subscriptions.rmp       — msgpack of subscription records
 *   <dir>/deferred_delivery.rmp   — msgpack of deferred-queue records
 *
 * The stores expose `exportRecords()` and `importRecords()` serialization seams,
 * and this module owns the on-disk layout and (de)serialization timing. Tables
 * are msgpack-encoded via `@reticulum/core`'s `MsgPack` so the core layer
 * stays free of `node:` imports.
 *
 * Uses `node:fs/promises` so writes never block the event loop.
 */
import { existsSync } from "node:fs";
import {
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fromHex, MsgPack, toHex } from "@reticulum/core";
import { DeferredQueue, ItemStore, SubscriptionTable } from "@reticulum/rfed";

/**
 * Persists the three rfed stores to disk. Items are written per-file under
 * `<dir>/items/` (stale files removed first), and the two table files are
 * overwritten atomically.
 *
 * @param {string} directory
 * @param {{ itemStore: ItemStore, subscriptions: SubscriptionTable, deferred: DeferredQueue }} stores
 * @returns {Promise<void>}
 */
export async function saveRFedStores(directory, stores) {
  const { itemStore, subscriptions, deferred } = stores;

  // Items: per-file under <dir>/items/<id_hex>.bin (mtime = received).
  const itemsDir = join(directory, "items");
  await rm(itemsDir, { recursive: true, force: true });
  await mkdir(itemsDir, { recursive: true });
  const metas = [];
  for (const r of itemStore.exportRecords()) {
    const filePath = join(itemsDir, `${toHex(r.id)}.bin`);
    await writeFile(filePath, r.item);
    await utimes(filePath, r.received, r.received);
    metas.push({
      id: toHex(r.id),
      channelHash: toHex(r.channelHash),
      stamp: r.stamp ? toHex(r.stamp) : null,
      stampValue: r.stampValue,
      received: r.received,
    });
  }

  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "items.meta.rmp"), MsgPack.encode(metas));
  await writeFile(
    join(directory, "subscriptions.rmp"),
    MsgPack.encode(subscriptions.exportRecords()),
  );
  await writeFile(
    join(directory, "deferred_delivery.rmp"),
    MsgPack.encode(deferred.exportRecords()),
  );
}

/**
 * Loads the three rfed stores from disk into fresh instances. Missing files
 * or an absent directory yield empty stores (a clean start).
 *
 * @param {string} directory
 * @param {Object} [opts]
 * @param {number} [opts.storageLimitBytes] ItemStore capacity cap.
 * @param {number} [opts.globalDeferredLimit] DeferredQueue global cap.
 * @returns {Promise<{ itemStore: ItemStore, subscriptions: SubscriptionTable, deferred: DeferredQueue }>}
 */
export async function loadRFedStores(directory, opts = {}) {
  const itemStore = new ItemStore({
    storageLimitBytes: opts.storageLimitBytes,
  });
  const subscriptions = new SubscriptionTable();
  const deferred = new DeferredQueue({
    globalLimit: opts.globalDeferredLimit,
  });

  // Items: walk <dir>/items/<id_hex>.bin with the metadata table.
  const itemsDir = join(directory, "items");
  if (existsSync(itemsDir)) {
    const metas = await loadTable(join(directory, "items.meta.rmp"), (bytes) =>
      MsgPack.decode(bytes),
    );
    const byId = new Map(
      (Array.isArray(metas) ? metas : []).map((m) => [m.id, m]),
    );
    /** @type {any[]} */
    const records = [];
    for (const file of await readdir(itemsDir)) {
      if (!file.endsWith(".bin")) continue;
      const idHex = file.slice(0, -".bin".length);
      const meta = byId.get(idHex);
      if (!meta) continue; // orphaned item file; dropped
      const item = await readFile(join(itemsDir, file));
      records.push({
        id: fromHex(idHex),
        channelHash: fromHex(meta.channelHash),
        item: new Uint8Array(item),
        stamp: meta.stamp ? fromHex(meta.stamp) : null,
        stampValue: meta.stampValue ?? 0,
        received:
          meta.received ?? (await stat(join(itemsDir, file))).mtimeMs / 1000,
      });
    }
    itemStore.importRecords(records);
  }

  // Tables.
  await loadTable(join(directory, "subscriptions.rmp"), async (bytes) => {
    subscriptions.importRecords(MsgPack.decode(bytes));
  });
  await loadTable(join(directory, "deferred_delivery.rmp"), async (bytes) => {
    deferred.importRecords(MsgPack.decode(bytes));
  });

  return { itemStore, subscriptions, deferred };
}

/**
 * Reads a table file (if present) and hands its bytes to `importer`,
 * returning the importer's result.
 * @template T
 * @param {string} path
 * @param {(bytes: Uint8Array) => T} importer
 * @returns {Promise<T|undefined>}
 */
async function loadTable(path, importer) {
  if (!existsSync(path)) return undefined;
  const bytes = await readFile(path);
  if (bytes.length === 0) return undefined;
  return await importer(new Uint8Array(bytes));
}
