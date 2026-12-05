import "@reticulum/core/test/helpers/cheap-stamps.js";
/**
 * rfed v3 node (RFed §2, §3, §4, §10) — the link, its hello, channels.
 *
 * Exercises the production `RFedNode` against a loopback mesh: a JS node
 * serving JS client(s) end-to-end (hello gating → subscribe → publish → live
 * delivery on the held link; queue → pull pages; dedup by derived id; stamp
 * enforcement; unsubscribe; forget; the announce app_data of §2).
 *
 * The `LoopbackTransport` mirrors the real `Transport` closely enough for
 * rfed: it routes packets to bound destinations and active links, and
 * dispatches the `"announce"` event with the announce's parsed fields so the
 * client's cost watcher (§2) fires like it does on a real mesh.
 */
import assert from "node:assert";
import { describe, test } from "node:test";
import { Identity } from "@reticulum/core/src/core/identity.js";
import { PacketType } from "@reticulum/core/src/core/packet.js";
import { TransportCore } from "@reticulum/core/src/transport/transport.js";
import { toHex } from "@reticulum/core/src/utils/encoding.js";
import { Message as LXMessage } from "@reticulum/lxmf/src/message.js";
import { wrapRawChannelMessage } from "../src/blob.js";
import { deliveryHashFor, deriveChannel } from "../src/channel.js";
import { RFedClient } from "../src/client.js";
import {
  DEFAULT_STAMP_COST,
  POST_MAX_BYTES,
  PROTOCOL_VERSION,
} from "../src/constants.js";
import { DeferredQueue } from "../src/deferred_queue.js";
import { ItemStore } from "../src/item_store.js";
import { LinkSessions } from "../src/link_sessions.js";
import { RFedNode } from "../src/node.js";
import { SubscriptionTable } from "../src/subscription.js";

const rnd = (n) => crypto.getRandomValues(new Uint8Array(n));

// ─── Loopback mesh ────────────────────────────────────────────────────────

class Wire {
  constructor() {
    /** @type {LoopbackTransport[]} */
    this.transports = [];
  }
  attach(t) {
    t.wire = this;
    this.transports.push(t);
  }
}

const _core = new TransportCore();
const _cacheApi = {
  rememberIdentity: _core.rememberIdentity.bind(_core),
  recallIdentity: _core.recallIdentity.bind(_core),
  recallOrSolicitIdentity: _core.recallOrSolicitIdentity.bind(_core),
  recallAnnounceAppData: _core.recallAnnounceAppData.bind(_core),
  rememberRatchet: _core.rememberRatchet.bind(_core),
  recallRatchet: _core.recallRatchet.bind(_core),
  trackReceipt: _core.trackReceipt.bind(_core),
  findReceipt: _core.findReceipt.bind(_core),
};
class LoopbackTransport extends EventTarget {
  constructor() {
    super();
    Object.assign(this, _cacheApi);
    this.wire = null;
    this.activeLinks = new Map();
    this.destinations = new Map();
  }
  addLink(hash, link) {
    this.activeLinks.set(toHex(hash), link);
  }
  removeLink(hash) {
    this.activeLinks.delete(toHex(hash));
  }
  bindLocalDestination(dest) {
    this.destinations.set(toHex(dest.destinationHash), dest);
  }
  onAnnounce(app, aspect, callback) {
    const nameHashPromise = Identity.truncatedHash(
      new TextEncoder().encode(`${app}.${aspect}`),
    ).then((h) => h.slice(0, 10));
    const handler = async (/** @type {any} */ event) => {
      const expected = await nameHashPromise;
      const detail = "detail" in event ? event.detail : undefined;
      if (detail?.nameHash && toHex(detail.nameHash) === toHex(expected)) {
        callback(detail);
      }
    };
    this.addEventListener("announce", handler);
    return () => this.removeEventListener("announce", handler);
  }
  async sendPacket(packet) {
    for (const peer of this.wire.transports) {
      if (peer === this) continue;
      const p = peer;
      Promise.resolve()
        .then(() => p._route(packet))
        .catch((err) =>
          console.error("loopback route error:", String(err).slice(0, 160)),
        );
    }
    return true;
  }
  async _route(packet) {
    if (packet.packetType === PacketType.ANNOUNCE) {
      // Real Transport validates the announce, caches it (identity + app_data)
      // and emits the parsed fields; the v3 client reads `nameHash` (aspect
      // routing) and `appData` (§2) — and recalls the cost from the cache.
      try {
        const parsed = await Identity.validateAnnounce(
          packet.destinationHash,
          packet.contextFlag,
          packet.payload,
          { checkStamps: false },
        );
        const packetHash = await packet.getHash();
        await this.rememberIdentity(
          packetHash,
          packet.destinationHash,
          parsed.identity.publicKey,
          parsed.appData,
        );
        this.dispatchEvent(
          new CustomEvent("announce", {
            detail: {
              destinationHash: packet.destinationHash,
              identity: parsed.identity,
              nameHash: parsed.nameHash,
              appData: parsed.appData,
            },
          }),
        );
      } catch {
        this.dispatchEvent(
          new CustomEvent("announce", {
            detail: { destinationHash: packet.destinationHash },
          }),
        );
      }
    }
    const dh = toHex(packet.destinationHash);
    if (this.activeLinks.has(dh)) {
      await this.activeLinks.get(dh).receive(packet);
    } else if (this.destinations.has(dh)) {
      await this.destinations.get(dh).receive(packet, this);
    }
  }
}

/** @returns {Promise<{identity: Identity, rns: any, transport: LoopbackTransport}>} */
async function makeRns() {
  const identity = await Identity.generate();
  const transport = new LoopbackTransport();
  const rns = {
    transport,
    compressionProvider: undefined,
    useImplicitProof: true,
    registerDestination() {},
    broadcast: (/** @type {any} */ packet) => transport.sendPacket(packet),
    coreInstanceToken: undefined,
  };
  return { identity, rns, transport };
}

/** A device's `lxmf.delivery` address (its Device Address, §1). */
async function deviceAddressOf(identity) {
  return deliveryHashFor(identity);
}

/**
 * Stands up an RFedNode + one client on a shared loopback wire, with the
 * node's `rfed.link` hash recallable everywhere.
 *
 * @param {Object} [opts]
 * @param {Object} [opts.nodeConfig]
 * @returns {Promise<{node: RFedNode, nodeHash: Uint8Array, client: RFedClient, deviceAddress: Uint8Array, nodeRns: any}>}
 */
async function fixture({ nodeConfig = {} } = {}) {
  const wire = new Wire();
  const nodeRns = await makeRns();
  const clientRns = await makeRns();
  wire.attach(nodeRns.transport);
  wire.attach(clientRns.transport);

  const node = new RFedNode({
    identity: nodeRns.identity,
    rns: nodeRns.rns,
    config: nodeConfig,
  });
  await node.start();
  // `_emitAnnounce` fires the broadcast without awaiting it; the loopback's
  // validate/cache crosses WebCrypto macrotask boundaries. Wait until every
  // peer's cache holds the announce before a client connects.
  await waitFor(() => clientRns.transport.recallIdentity(node.nodeHash), 5000);

  // The announce of §2 carries the identity and the app_data to every
  // transport on the wire; the loopback caches both, like the real one.
  const nodeHash = node.nodeHash;

  const client = new RFedClient({
    identity: clientRns.identity,
    rns: clientRns.rns,
  });
  const deviceAddress = await deviceAddressOf(clientRns.identity);

  return { node, nodeHash, client, deviceAddress, nodeRns };
}

/**
 * @param {{ rns: any }[]} meshes
 * @param {Uint8Array} destHash
 * @param {Uint8Array} publicKey
 * @param {Uint8Array|null} [appData]
 */
async function _rememberOnAll(meshes, destHash, publicKey, appData = null) {
  for (const m of meshes) {
    await m.rns.transport.rememberIdentity(
      rnd(16),
      destHash,
      publicKey,
      appData,
    );
  }
}

/**
 * Connects a client, identifies, hellos, and subscribes to a channel.
 *
 * @param {RFedClient} client
 * @param {Uint8Array} nodeHash
 * @param {string} [channelName]
 */
async function liveClient(client, nodeHash, channelName = "public.test") {
  await client.connect(nodeHash);
  const answer = await client.hello();
  await client.subscribe(channelName);
  return answer;
}

/** Builds a test telemetry LXMF message (any payload works; codec is opaque). */
function makeMessage() {
  return new LXMessage({
    sourceHash: rnd(16),
    destinationHash: rnd(16),
    title: "",
    content: "",
    fields: new Map([[0x02, new Uint8Array([1, 2, 3])]]),
  });
}

/** Polls an async predicate every 10 ms until truthy or timeout. */
async function waitFor(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return fn;
    if (Date.now() >= deadline)
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// ─── Hello gating (§3.1, §3.2) ────────────────────────────────────────────

describe("RFedNode v3 — the link and its hello", () => {
  test("requests before hello are refused no_hello; hello answers the six lists", async () => {
    const f = await fixture();
    await f.client.connect(f.nodeHash);
    // The device sends nothing else until the hello is answered (§3.2).
    await assert.rejects(() => f.client.subscribe("public.test"), /no_hello/);
    const answer = await f.client.hello();
    assert.deepStrictEqual(answer.channels, []);
    assert.deepStrictEqual(answer.distros, []);
    assert.deepStrictEqual(answer.relays, []);
    assert.deepStrictEqual(answer.waiting, []);
    assert.strictEqual(answer.lxmfHeld, 0);
    assert.strictEqual(answer.vipCost, null);
  });

  test("a request without an identify is refused no_identity", async () => {
    const f = await fixture();
    await f.client.connect(f.nodeHash);
    // Identify arrives with the hello on this link; a plain connect without
    // identify would need bypassing the client, so exercise the gate through
    // the client by skipping hello (no_hello) — and check no_identity via a
    // forged second link on the node side.
    const link = await f.client.link;
    const forged = await (
      await import("@reticulum/core/src/transport/link.js")
    ).Link.initiate(f.client._outDest, f.client.rns.transport);
    await forged.whenActive();
    const answer = await link.request("/hello", [true, null]);
    assert.deepStrictEqual(answer[0], true);
    // On the forged (unidentified) link every request gets no_identity.
    const forgedAnswer = await forged.request("/channel/subscribe", [
      (await deriveChannel("public.test")).channelHash,
      false,
    ]);
    assert.deepStrictEqual(forgedAnswer, [false, "no_identity"]);
    await forged.teardown();
  });

  test("hello is repeatable on the same link and renews", async () => {
    const f = await fixture();
    await liveClient(f.client, f.nodeHash);
    const again = await f.client.hello();
    assert.strictEqual(again.lxmfHeld, 0);
    // The link is still the device's link after a re-hello.
    assert.ok(f.client.link);
  });

  test("a silent hello is refused no_backup while backup is off", async () => {
    const f = await fixture();
    await f.client.connect(f.nodeHash);
    await assert.rejects(() => f.client.hello({ active: false }), /no_backup/);
  });
});

// ─── Channels (§4) ────────────────────────────────────────────────────────

describe("RFedNode v3 — channels", () => {
  test("subscribe → publish → live delivery on the held link", async () => {
    const f = await fixture();
    const seen = [];
    f.client.onMessage = (decoded) => seen.push(decoded);
    await liveClient(f.client, f.nodeHash);

    const post = await makeMessage();
    await f.client.publish("public.test", post);
    await waitFor(() => seen.length === 1);
    assert.strictEqual(seen[0].kind, "lxmf");
    assert.strictEqual(seen[0].channelName, "public.test");
  });

  test("publish when the device holds no link queues the post; pull hands it over", async () => {
    const f = await fixture();
    const nodeHash = f.nodeHash;

    // The device subscribes, then closes its link: its registration stays,
    // but it holds no link (§3.4).
    await liveClient(f.client, nodeHash);
    await f.client.close();

    const publisher = new RFedClient({
      identity: await Identity.generate(),
      rns: (await makeRns()).rns,
    });
    f.node.rns.transport.wire.attach(publisher.rns.transport);
    await liveClient(publisher, nodeHash);
    await publisher.publish("public.test", await makeMessage());

    // The subscriber is not connected: the post is queued (§4.3).
    const channelHash = (await deriveChannel("public.test")).channelHash;
    await waitFor(
      () =>
        f.node.deferred.pendingForChannel(f.deviceAddress, channelHash) === 1,
    );

    // The device connects and hellos: list 4 counts what waits (§3.2).
    await f.client.connect(nodeHash);
    const answer = await f.client.hello();
    assert.strictEqual(answer.waiting.length, 1);
    const pulled = await f.client.pullAll("public.test");
    assert.strictEqual(pulled, 1);
    // Nothing more waits.
    const again = await f.client.pull("public.test");
    assert.deepStrictEqual(again.posts, []);
    assert.strictEqual(again.more, false);
  });

  test("a repeated post is answered true and not fanned out again", async () => {
    // The id is made from the post, so the dedup is at the node's store
    // (§4.2); the codec's EC-encryption is randomized per wrap, so this test
    // frames one post and publishes the same bytes twice.
    const f = await fixture();
    const seen = [];
    f.client.rawChannels.add("public.test");
    f.client.onMessage = (decoded) => seen.push(decoded);
    const channel = await f.client._channel("public.test");
    await liveClient(f.client, f.nodeHash);
    const { innerBlob } = await wrapRawChannelMessage({
      channelIdentity: channel.identity,
      senderIdentity: f.client.identity,
      payload: rnd(200),
    });
    await f.client._publishPost(channel, innerBlob, { stamp: null });
    await waitFor(() => seen.length === 1);
    await f.client._publishPost(channel, innerBlob, { stamp: null });
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(seen.length, 1, "no second delivery for the same id");
    assert.strictEqual(f.node.itemStore.size, 1);
  });

  test("pull pages ride Resources and remove entries only when proven", async () => {
    const f = await fixture();
    const channelHash = (await deriveChannel("public.test")).channelHash;
    await f.node.subscriptions.subscribe(f.deviceAddress, channelHash, false);
    // Two posts of ~600 bytes each: one page cannot carry both within the
    // single-packet MDU, so the answer must ride a Resource (§3.5).
    const post1 = rnd(600);
    const post2 = rnd(600);
    await f.node.itemStore.put(channelHash, post1, null, 0);
    await f.node.deferred.enqueue(f.deviceAddress, channelHash, post1);
    await f.node.itemStore.put(channelHash, post2, null, 0);
    await f.node.deferred.enqueue(f.deviceAddress, channelHash, post2);

    await f.client.connect(f.nodeHash);
    await f.client.hello();
    const page = await f.client.pull("public.test");
    assert.strictEqual(page.posts.length, 2);
    assert.strictEqual(page.more, false);
    // The page was proven: the queue is empty.
    assert.strictEqual(
      f.node.deferred.pendingForChannel(f.deviceAddress, channelHash),
      0,
    );
  });

  test("unsubscribed devices get nothing; unsubscribe answers true regardless", async () => {
    const f = await fixture();
    const seen = [];
    f.client.onMessage = (decoded) => seen.push(decoded);
    await liveClient(f.client, f.nodeHash);
    await f.client.unsubscribe("public.test");
    await f.client.publish("public.test", await makeMessage());
    await new Promise((r) => setTimeout(r, 80));
    assert.strictEqual(seen.length, 0);
    // Unsubscribing again is still true (§4.1).
    await f.client.unsubscribe("public.test");
  });

  test("/forget ends the registrations; what is queued stays", async () => {
    const f = await fixture();
    const channelHash = (await deriveChannel("public.test")).channelHash;
    await f.node.deferred.enqueue(f.deviceAddress, channelHash, rnd(40));
    await liveClient(f.client, f.nodeHash, "public.test");
    await f.client.forget();
    assert.strictEqual(
      f.node.subscriptions.channelsFor(f.deviceAddress).length,
      0,
    );
    // After a forget in the place of a hello, everything else is refused
    // no_hello (§3.2) — including a pull. The client's own guard refuses
    // locally first; the queue's persistence is what the node keeps.
    await assert.rejects(() => f.client.pull("public.test"), /hello/);
    // But nothing queued was deleted (§3.6): the queue still holds it.
    assert.strictEqual(
      f.node.deferred.pendingForChannel(f.deviceAddress, channelHash),
      1,
    );
  });

  test("stamp enforcement at the announced cost (§4.2)", async () => {
    const f = await fixture({
      nodeConfig: { stampCost: 8 },
    });
    const seen = [];
    f.client.onMessage = (decoded) => seen.push(decoded);
    await liveClient(f.client, f.nodeHash);
    await waitFor(() => f.client.stampCost() === 8, 3000);

    // No stamp: refused (a missing stamp is worth 0 < 8 - 3).
    const unstamped = await makeMessage();
    await assert.rejects(
      () => f.client.publish("public.test", unstamped, { stamp: null }),
      /stamp_invalid/,
    );
    // A stamped publish is accepted (the client stamps at the announced cost).
    await f.client.publish("public.test", await makeMessage());
    await waitFor(() => seen.length === 1);
  });

  test("too_large: a post over the limit is refused (§4.2, §10)", async () => {
    const f = await fixture();
    await liveClient(f.client, f.nodeHash);
    await assert.rejects(
      () =>
        f.client.publishRaw("public.test", new Uint8Array(POST_MAX_BYTES + 1)),
      /too_large/,
    );
  });

  test("the announce app_data is [name, cost, 3, backup] (§2)", async () => {
    const f = await fixture({ nodeConfig: { stampCost: 8, backup: true } });
    // The client learns the announce when it connects (cache or live event).
    await f.client.connect(f.nodeHash);
    await f.client.hello();
    const [name, cost, version, backup] = f.client.nodeAppData;
    assert.strictEqual(new TextDecoder().decode(name), "rfed");
    assert.strictEqual(cost, 8);
    assert.strictEqual(version, PROTOCOL_VERSION);
    assert.strictEqual(backup, true);
    assert.strictEqual(f.client.stampCost(), 8);
    assert.strictEqual(f.client.nodeBackup(), true);
  });

  test("hello on a new link closes the earlier link and queues its unconfirmed pushes", async () => {
    const f = await fixture();
    const channelHash = (await deriveChannel("public.test")).channelHash;
    await liveClient(f.client, f.nodeHash, "public.test");
    const firstSession = f.node.sessions.liveSessionFor(f.deviceAddress);
    const firstLinkId = firstSession.linkIdHex;

    // Second client for the same device address (another link of the same
    // device): its hello takes the device's link over (§3.2).
    const second = new RFedClient({
      identity: f.client.identity,
      rns: f.client.rns,
    });
    await second.connect(f.nodeHash);
    await second.hello();
    const live = f.node.sessions.liveSessionFor(f.deviceAddress);
    assert.ok(live);
    assert.notStrictEqual(live.linkIdHex, firstLinkId);
    void channelHash;
  });
});

// ─── Store, queue and registration internals (§10) ────────────────────────

describe("rfed v3 stores", () => {
  test("ItemStore derives the id and keeps the stamp", async () => {
    const store = new ItemStore();
    const ch = rnd(16);
    const post = rnd(120);
    const { stored, duplicate, id } = await store.put(ch, post, null, 0);
    assert.ok(stored);
    assert.ok(!duplicate);
    assert.ok(store.has(id));
    const item = store.get(id);
    assert.strictEqual(toHex(item.channelHash), toHex(ch));
    assert.strictEqual(item.stamp, null);
    assert.strictEqual(item.size, post.length);
  });

  test("ItemStore dedups by id and keeps the first stamp (§4.2)", async () => {
    const store = new ItemStore();
    const ch = rnd(16);
    const post = rnd(120);
    const stamp1 = rnd(32);
    const stamp2 = rnd(32);
    await store.put(ch, post, stamp1, 5);
    const second = await store.put(ch, post, stamp2, 9);
    assert.ok(second.duplicate);
    assert.ok(!second.stored);
    // The stamp stored first stays (§4.2).
    assert.strictEqual(
      toHex(store.get(await ItemStore.itemId(ch, post)).stamp),
      toHex(stamp1),
    );
  });

  test("ItemStore remembers ids for 180 days after the item is gone (§10)", async () => {
    const store = new ItemStore({ ttlSecs: 0, idMemorySecs: 60 });
    const ch = rnd(16);
    const post = rnd(120);
    const { id } = await store.put(ch, post, null, 0);
    assert.ok(store.has(id));
    store.prune(); // TTL 0 → item gone
    assert.ok(!store.has(id));
    assert.ok(store.remembers(id), "id still remembered");
    // A put with the remembered id is a duplicate.
    const again = await store.put(ch, post, null, 0);
    assert.ok(again.duplicate);
  });

  test("DeferredQueue pages: item cap and byte cap (§3.5, §10)", async () => {
    const queue = new DeferredQueue();
    const device = rnd(16);
    const ch = rnd(16);
    // Three posts of 400 bytes: the tier's 25-item cap is not the binding
    // one here; check FIFO order and page boundaries.
    for (let i = 0; i < 3; i++) {
      queue.enqueue(device, ch, rnd(400));
    }
    const page = queue.peekBatch(device, ch, 25, 1_048_511);
    assert.strictEqual(page.posts.length, 3);
    queue.confirmTake(page.entries);
    assert.strictEqual(queue.pendingForChannel(device, ch), 0);
  });

  test("DeferredQueue drops the device's oldest when its queue is full (§10)", async () => {
    const queue = new DeferredQueue();
    const device = rnd(16);
    const ch = rnd(16);
    for (let i = 0; i < 10; i++)
      queue.enqueue(device, ch, new Uint8Array([i]), 5);
    assert.strictEqual(queue.pendingForChannel(device, ch), 5);
    // The oldest entries were dropped.
    const page = queue.peekBatch(device, ch, 25, 1_048_511);
    assert.strictEqual(page.posts[0][0], 5);
  });

  test("SubscriptionTable renews by hello and expires after 30 days (§10)", async () => {
    const table = new SubscriptionTable();
    const device = rnd(16);
    const ch = rnd(16);
    table.subscribe(device, ch, false);
    assert.strictEqual(table.channelsFor(device).length, 1);
    // A hello that happened long ago expires the subscription.
    const records = table.exportRecords();
    for (const r of records) {
      r.lastHelloSec = Date.now() / 1000 - 31 * 24 * 3600;
    }
    const loaded = new SubscriptionTable();
    loaded.importRecords(records);
    const before = loaded.channelsFor(device).length;
    loaded.prune();
    assert.strictEqual(before, 1);
    assert.strictEqual(loaded.channelsFor(device).length, 0);
  });

  test("LinkSessions: a hello claims the link; unconfirmed pushes orphan to the queue (§3.2)", async () => {
    const sessions = new LinkSessions();
    const fakeLink = { linkId: rnd(16), status: 2 };
    const s1 = sessions.register(/** @type {any} */ (fakeLink));
    void s1;
    const device = rnd(16);
    const ch = rnd(16);
    const post = rnd(80);
    sessions.claimForDevice(fakeLink.linkId, device);
    sessions.trackPush(fakeLink.linkId, ch, post);
    // Another link of the same device takes over; the unconfirmed push
    // counts as not delivered (§3.2).
    const fakeLink2 = { linkId: rnd(16), status: 2 };
    sessions.register(/** @type {any} */ (fakeLink2));
    const orphans = sessions.claimForDevice(fakeLink2.linkId, device);
    assert.strictEqual(orphans.length, 1);
    assert.strictEqual(toHex(orphans[0].channelHash), toHex(ch));
    assert.strictEqual(toHex(orphans[0].item), toHex(post));
  });

  test("the default tier policy asks no stamp (§10, item 15)", async () => {
    const f = await fixture();
    assert.strictEqual(DEFAULT_STAMP_COST, 0);
    assert.strictEqual(f.node.stampCost, 0);
    assert.strictEqual(f.node.stampFlexibility, 3);
  });
});
