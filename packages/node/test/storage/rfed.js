/**
 * rfed v3 filesystem persistence — `loadRFedStores`/`saveRFedStores`
 * round-trips the three in-memory stores (ItemStore, SubscriptionTable,
 * DeferredQueue) through the on-disk layout (`items/<id_hex>.bin` +
 * `items.meta.rmp` + the two `*.rmp` tables), preserving item `received`
 * timestamps (via mtime and the metadata table), stamps, and the hello
 * renewal times behind subscriptions.
 */
import assert from "node:assert";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { toHex } from "@reticulum/core";
import { DeferredQueue, ItemStore, SubscriptionTable } from "@reticulum/rfed";
import { loadRFedStores, saveRFedStores } from "../../src/storage/rfed.js";

/** Creates an isolated temp dir and returns it plus a cleanup fn. */
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "rjs-rfed-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));

describe("rfed FS persistence — round-trip (v3)", () => {
  test("empty store: load on a missing dir yields fresh stores", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const stores = await loadRFedStores(dir);
      assert.strictEqual(stores.itemStore.size, 0);
      assert.strictEqual(stores.subscriptions.exportRecords().length, 0);
      assert.strictEqual(stores.deferred.total, 0);
    } finally {
      cleanup();
    }
  });

  test("save then load reproduces items, subscriptions, deferred", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const chA = rnd(16);
      const chB = rnd(16);
      const itemStore = new ItemStore();
      const { id: idA } = await itemStore.put(chA, rnd(64), null, 0);
      const { id: idB } = await itemStore.put(chB, rnd(64), rnd(32), 5);

      const subscriptions = new SubscriptionTable();
      const device = rnd(16);
      subscriptions.subscribe(device, chA, true);

      const deferred = new DeferredQueue();
      deferred.enqueue(device, chA, rnd(32), 256);

      await saveRFedStores(dir, { itemStore, subscriptions, deferred });

      // On-disk layout: items/<id_hex>.bin + items.meta.rmp + two .rmp files.
      assert.ok(readdirSync(join(dir, "items")).includes(`${toHex(idA)}.bin`));
      for (const f of [
        "items.meta.rmp",
        "subscriptions.rmp",
        "deferred_delivery.rmp",
      ]) {
        assert.ok(readdirSync(dir).includes(f), `missing ${f}`);
      }

      // Load into fresh stores and compare.
      const loaded = await loadRFedStores(dir);
      assert.strictEqual(loaded.itemStore.size, 2);
      assert.ok(loaded.itemStore.has(idA));
      const metaB = loaded.itemStore.metaFor(idB);
      assert.ok(metaB);
      assert.ok(metaB.stamp);
      assert.strictEqual(metaB.stampValue, 5);
      assert.strictEqual(toHex(metaB.channelHash), toHex(chB));

      assert.strictEqual(loaded.subscriptions.exportRecords().length, 1);
      assert.ok(loaded.subscriptions.has(device, chA));
      assert.strictEqual(loaded.subscriptions.wakeFlag(device, chA), true);

      assert.strictEqual(loaded.deferred.total, 1);
      assert.ok(loaded.deferred.hasPending(device));
      const page = loaded.deferred.peekBatch(device, chA, 25, 1_048_511);
      assert.strictEqual(page.posts.length, 1);
    } finally {
      cleanup();
    }
  });

  test("subscription hello times survive the round-trip (§10 renewal)", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const ch = rnd(16);
      const subscriptions = new SubscriptionTable();
      const device = rnd(16);
      subscriptions.subscribe(device, ch, false);
      const ago = Date.now() / 1000 - 10 * 24 * 3600;
      const aged = subscriptions.exportRecords().map((r) => ({
        ...r,
        lastHelloSec: ago,
      }));
      const reloaded = new SubscriptionTable();
      reloaded.importRecords(aged);

      await saveRFedStores(dir, {
        itemStore: new ItemStore(),
        subscriptions: reloaded,
        deferred: new DeferredQueue(),
      });

      const loaded = await loadRFedStores(dir);
      const record = loaded.subscriptions.exportRecords()[0];
      assert.ok(Math.abs(record.lastHelloSec - ago) < 1);
    } finally {
      cleanup();
    }
  });

  test("save rewrites the items tree (stale items are removed)", async () => {
    const { dir, cleanup } = tempDir();
    try {
      const ch = rnd(16);
      const s1 = new ItemStore();
      const { id: staleId } = await s1.put(ch, rnd(16), null, 0);
      await saveRFedStores(dir, {
        itemStore: s1,
        subscriptions: new SubscriptionTable(),
        deferred: new DeferredQueue(),
      });

      // Second save with a different store that omits the first item.
      const s2 = new ItemStore();
      await s2.put(ch, rnd(16), null, 0);
      await saveRFedStores(dir, {
        itemStore: s2,
        subscriptions: new SubscriptionTable(),
        deferred: new DeferredQueue(),
      });

      const loaded = await loadRFedStores(dir);
      assert.strictEqual(loaded.itemStore.size, 1);
      assert.ok(!loaded.itemStore.has(staleId));
    } finally {
      cleanup();
    }
  });
});
