import "../helpers/cheap-stamps.js";
/**
 * Tests for `path?` request / response (SPEC.md §7.1 / §7.2 — leaf minimum).
 *
 * Covers the well-known request destination hash, the request-payload layout,
 * tag-based dedup, tagless-request rejection, and the branch-1 response (a
 * local destination answers with a PATH_RESPONSE announce).
 */
import assert from "node:assert";
import test from "node:test";
import { Destination } from "../../src/core/destination.js";
import { Identity } from "../../src/core/identity.js";
import {
  ContextType,
  DestType,
  Packet,
  PacketType,
} from "../../src/core/packet.js";
import { Interface } from "../../src/interfaces/base.js";
import { TransportCore } from "../../src/transport/transport.js";
import { bytesEqual, toHex } from "../../src/utils/encoding.js";
import { waitFor } from "../helpers/wait-for.js";

/** Captures broadcast packets (announces / path-responses). */
class CapturingLayer {
  constructor() {
    /** @type {Packet[]} */
    this.packets = [];
    this.useImplicitProof = true;
  }
  /** @param {Packet} pkt */
  broadcast(pkt) {
    this.packets.push(pkt);
  }
}

/**
 * @param {Uint8Array} targetHash
 * @param {Uint8Array} tag
 * @returns {Uint8Array} leaf-form path? payload: target(16) || tag(16).
 */
function leafPayload(targetHash, tag) {
  // RNS 1.6.0 form: dest_hash | transport_id | tag (48 bytes).
  const p = new Uint8Array(48);
  p.set(targetHash, 0);
  p.set(new Uint8Array(16).fill(0xab), 16); // requesting transport id
  p.set(tag, 32);
  return p;
}

test("the path-request destination hash is the well-known constant", async () => {
  const transport = new TransportCore();
  const hash = await transport._pathRequestDestHash();
  assert.strictEqual(
    toHex(hash),
    "6b9f66014d9853faab220fba47d02761",
    "every node must resolve rnstransport.path.request identically",
  );
});

test("requestPath emits a stamped DATA packet to the path-request dest (RNS 1.6.1 default)", async () => {
  const transport = new TransportCore();
  /** @type {Packet[]} */ const captured = [];
  transport.broadcast = (/** @type {Packet} */ pkt) => captured.push(pkt);

  const target = crypto.getRandomValues(new Uint8Array(16));
  await transport.requestPath(target);

  assert.strictEqual(captured.length, 1);
  const pkt = captured[0];
  assert.strictEqual(pkt.packetType, PacketType.DATA);
  assert.strictEqual(pkt.destinationType, DestType.PLAIN);
  assert.strictEqual(pkt.contextByte, ContextType.NONE);
  assert.ok(
    bytesEqual(
      /** @type {Uint8Array} */ (pkt.destinationHash),
      await transport._pathRequestDestHash(),
    ),
  );
  assert.strictEqual(
    pkt.payload.length,
    64,
    "stamped form is target(16)+transport_id(16)+tag(16)+ext(2+14)",
  );
  assert.ok(bytesEqual(pkt.payload.slice(0, 16), target));
  // The transport-id slot must be non-zero.
  assert.notDeepStrictEqual(
    Array.from(pkt.payload.slice(16, 32)),
    new Array(16).fill(0),
  );
  // The tag half must be non-zero random bytes.
  assert.notDeepStrictEqual(
    Array.from(pkt.payload.slice(32, 48)),
    new Array(16).fill(0),
  );
  // The stamp extension: marker + flags + 14-byte stamp.
  assert.strictEqual(pkt.payload[48], 0xc1);
  assert.strictEqual(pkt.payload[49], 0x00);
});

test("requestPath emits the unstamped 48-byte form with stamping off", async () => {
  const original = TransportCore.STAMP_PATH_REQUESTS;
  TransportCore.STAMP_PATH_REQUESTS = false;
  try {
    const transport = new TransportCore();
    /** @type {Packet[]} */ const captured = [];
    transport.broadcast = (/** @type {Packet} */ pkt) => captured.push(pkt);

    const target = crypto.getRandomValues(new Uint8Array(16));
    await transport.requestPath(target);

    assert.strictEqual(captured.length, 1);
    const pkt = captured[0];
    assert.strictEqual(
      pkt.payload.length,
      48,
      "unstamped form is target(16)+transport_id(16)+tag(16)",
    );
  } finally {
    TransportCore.STAMP_PATH_REQUESTS = original;
  }
});

test("requestPath rejects a non-16-byte destination hash", async () => {
  const transport = new TransportCore();
  await assert.rejects(
    () => transport.requestPath(new Uint8Array(10)),
    /16-byte destination hash/,
  );
});

test("a path request for a local destination triggers a PATH_RESPONSE announce", async () => {
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  const dest = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();
  transport.bindLocalDestination(dest);

  const tag = crypto.getRandomValues(new Uint8Array(16));
  const req = new Packet({
    packetType: PacketType.DATA,
    destinationType: DestType.PLAIN,
    destinationHash: await transport._pathRequestDestHash(),
    contextByte: ContextType.NONE,
    payload: leafPayload(/** @type {Uint8Array} */ (dest.destinationHash), tag),
  });
  await transport._handlePathRequest(req, null);

  assert.strictEqual(layer.packets.length, 1, "one path-response announce");
  const resp = layer.packets[0];
  assert.strictEqual(resp.packetType, PacketType.ANNOUNCE);
  assert.strictEqual(resp.contextByte, ContextType.PATH_RESPONSE);
  assert.ok(
    bytesEqual(
      /** @type {Uint8Array} */ (resp.destinationHash),
      /** @type {Uint8Array} */ (dest.destinationHash),
    ),
  );
});

test("a retransmitted path request with the same tag is deduped", async () => {
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  const dest = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();
  transport.bindLocalDestination(dest);

  const tag = crypto.getRandomValues(new Uint8Array(16));
  const req = new Packet({
    packetType: PacketType.DATA,
    destinationType: DestType.PLAIN,
    destinationHash: await transport._pathRequestDestHash(),
    contextByte: ContextType.NONE,
    payload: leafPayload(/** @type {Uint8Array} */ (dest.destinationHash), tag),
  });
  await transport._handlePathRequest(req, null);
  layer.packets.length = 0;
  await transport._handlePathRequest(req, null); // identical tag

  assert.strictEqual(
    layer.packets.length,
    0,
    "duplicate (target, tag) must not trigger a second announce",
  );
});

test("a tagless path request (16-byte payload) is dropped", async () => {
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  const dest = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();
  transport.bindLocalDestination(dest);

  const tagless = new Uint8Array(16); // target only, no tag
  tagless.set(/** @type {Uint8Array} */ (dest.destinationHash), 0);
  const req = new Packet({
    packetType: PacketType.DATA,
    destinationType: DestType.PLAIN,
    destinationHash: await transport._pathRequestDestHash(),
    contextByte: ContextType.NONE,
    payload: tagless,
  });
  await transport._handlePathRequest(req, null);
  assert.strictEqual(layer.packets.length, 0);
});

test("a leaf does not answer a path request for a destination it doesn't own", async () => {
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();

  const foreignTarget = crypto.getRandomValues(new Uint8Array(16));
  const tag = crypto.getRandomValues(new Uint8Array(16));
  const req = new Packet({
    packetType: PacketType.DATA,
    destinationType: DestType.PLAIN,
    destinationHash: await transport._pathRequestDestHash(),
    contextByte: ContextType.NONE,
    payload: leafPayload(foreignTarget, tag),
  });
  await transport._handlePathRequest(req, null);
  assert.strictEqual(
    layer.packets.length,
    0,
    "leaf can't fulfil foreign requests",
  );
});

test("the transport-form (48-byte) payload is parsed with transport_id + tag", async () => {
  // §7.2.1: len > 32 → [16:32] is transport_id (ignored on a leaf), tag at [32:48].
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  const dest = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();
  transport.bindLocalDestination(dest);

  const transportId = crypto.getRandomValues(new Uint8Array(16));
  const tag = crypto.getRandomValues(new Uint8Array(16));
  const payload = new Uint8Array(48);
  payload.set(/** @type {Uint8Array} */ (dest.destinationHash), 0);
  payload.set(transportId, 16);
  payload.set(tag, 32);
  const req = new Packet({
    packetType: PacketType.DATA,
    destinationType: DestType.PLAIN,
    destinationHash: await transport._pathRequestDestHash(),
    contextByte: ContextType.NONE,
    payload,
  });
  await transport._handlePathRequest(req, null);
  assert.strictEqual(layer.packets.length, 1, "tag is present → respond");
});

test("end-to-end: A requests a path, B answers, A receives a validated announce", async () => {
  // Two transports wired back-to-back via a loopback interface pair.
  const transportA = new TransportCore();
  const transportB = new TransportCore();

  const ifaceA = Object.assign(new EventTarget(), {
    name: "a-b",
    _packetWriter: {
      write: async (/** @type {Packet} */ pkt) => {
        setImmediate(() => transportB._routeIncomingPacket(pkt, ifaceA));
      },
    },
  });
  const ifaceB = Object.assign(new EventTarget(), {
    name: "b-a",
    _packetWriter: {
      write: async (/** @type {Packet} */ pkt) => {
        setImmediate(() => transportA._routeIncomingPacket(pkt, ifaceB));
      },
    },
  });
  transportA.addInterface(ifaceA, true);
  transportB.addInterface(ifaceB, true);

  // B owns the target destination.
  const identityB = await Identity.generate();
  const destB = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identityB,
    /** @type {any} */ ({
      broadcast: (/** @type {Packet} */ pkt) => transportB.broadcast(pkt),
      useImplicitProof: true,
    }),
  );
  transportB.bindLocalDestination(destB);

  /** @type {any} */
  let received = null;
  transportA.addEventListener("announce", (event) => {
    received = /** @type {CustomEvent} */ (event).detail;
  });

  // A asks for a path to B.
  await transportA.requestPath(
    /** @type {Uint8Array} */ (destB.destinationHash),
  );

  // Let the async request → response → announce round-trip complete —
  // deterministically (a fixed sleep races the chain it waits for).
  await waitFor(() => received);

  assert.ok(received, "A should receive B's path-response announce");
  assert.ok(
    bytesEqual(received.destinationHash, destB.destinationHash),
    "the announce must be for B's destination",
  );
  assert.ok(
    bytesEqual(received.identity.identityHash, identityB.identityHash),
    "A must learn B's identity from the announce",
  );
});

// ---------------------------------------------------------------------
// Ingress burst control + path-response cache (work doc #31 steps 1–2,
// mirroring the Python reference's ingress control and path_responses)
// ---------------------------------------------------------------------

/**
 * Builds a transport + owned destination whose path-response announces are
 * captured, plus a real `Interface` as the receiving interface.
 * @returns {Promise<{transport: TransportCore, dest: any, layer: CapturingLayer, iface: import("../../src/interfaces/base.js").Interface}>}
 */
async function prFixture() {
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  const dest = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();
  transport.bindLocalDestination(dest);
  const iface = new Interface();
  iface.name = "pr-fixture";
  return { transport, dest, layer, iface };
}

test("a latched PR ingress burst drops unique-tag path requests", async () => {
  const { transport, dest, layer, iface } = await prFixture();
  // Pre-latch a burst (activation just now — hold has not elapsed).
  iface.icPrBurstActive = true;
  iface.icPrBurstActivated = Date.now() / 1000;

  const tag = crypto.getRandomValues(new Uint8Array(16));
  const req = new Packet({
    packetType: PacketType.DATA,
    destinationType: DestType.PLAIN,
    destinationHash: await transport._pathRequestDestHash(),
    contextByte: ContextType.NONE,
    payload: leafPayload(/** @type {Uint8Array} */ (dest.destinationHash), tag),
  });
  await transport._handlePathRequest(req, iface);

  assert.strictEqual(layer.packets.length, 0, "burst → dropped, no response");
  // The PR still counted toward the frequency window before the drop.
  assert.strictEqual(iface.ipFreqDeque.length, 1);
});

test("a flood of unique-tag PRs latches the burst and bounds responses", async () => {
  const { transport, dest, layer, iface } = await prFixture();

  // Fire 10 unique-tag PRs back-to-back (the "75 PRs/s" pattern): a new
  // interface (age < 2 h) latches at > 3/s, so only the first few are
  // answered before the burst detector kicks in.
  for (let i = 0; i < 10; i++) {
    const tag = crypto.getRandomValues(new Uint8Array(16));
    const req = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.PLAIN,
      destinationHash: await transport._pathRequestDestHash(),
      contextByte: ContextType.NONE,
      payload: leafPayload(
        /** @type {Uint8Array} */ (dest.destinationHash),
        tag,
      ),
    });
    await transport._handlePathRequest(req, iface);
  }

  assert.strictEqual(iface.icPrBurstActive, true, "burst must latch");
  assert.ok(
    layer.packets.length < 10,
    `responses must be bounded by the burst detector (got ${layer.packets.length})`,
  );
  assert.ok(layer.packets.length >= 1, "early PRs are still answered");
});

test("a retransmitted PR reuses the cached announce payload (path_responses)", async () => {
  const { transport, dest, layer } = await prFixture();
  const tag = crypto.getRandomValues(new Uint8Array(16));

  const req = async () =>
    new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.PLAIN,
      destinationHash: await transport._pathRequestDestHash(),
      contextByte: ContextType.NONE,
      payload: leafPayload(
        /** @type {Uint8Array} */ (dest.destinationHash),
        tag,
      ),
    });

  await transport._handlePathRequest(await req(), null);
  assert.strictEqual(layer.packets.length, 1);
  assert.strictEqual(
    dest.pathResponses.size,
    1,
    "tagged response cached (Python path_responses)",
  );

  // Simulate the transport tag ring having overflowed (the scenario the
  // cache defends against): clear it so the same-tag PR is processed again.
  transport.discoveryPrTags.clear();
  await transport._handlePathRequest(await req(), null);

  assert.strictEqual(layer.packets.length, 2);
  assert.ok(
    bytesEqual(layer.packets[0].payload, layer.packets[1].payload),
    "same tag → cached announce payload retransmitted, no re-signing",
  );
});

test("path-response cache entries expire after PR_TAG_WINDOW_SECS", async () => {
  const { dest } = await prFixture();

  // Plant a stale entry and prune.
  dest.pathResponses.set("deadbeef", {
    time: Date.now() / 1000 - (Destination.PR_TAG_WINDOW_SECS + 5),
    announceData: new Uint8Array(1),
    hasRatchet: false,
  });
  dest._prunePathResponses();
  assert.strictEqual(dest.pathResponses.size, 0, "stale entry pruned");
});

// ---------------------------------------------------------------------
// Egress discipline (work doc #31 step 4 — Python path_requests table,
// PATH_REQUEST_MIN_INTERVAL_SECS automated-request gate, outbound-PR tracking)
// ---------------------------------------------------------------------

test("requestPath records the timestamp and outbound-PR samples", async () => {
  const transport = new TransportCore();
  /** @type {Packet[]} */ const captured = [];
  transport.broadcast = (/** @type {Packet} */ pkt) => captured.push(pkt);
  const iface = new Interface();
  iface.sentPathRequest = () => iface.opFreqDeque.push(Date.now() / 1000);
  transport.interfaces.add(iface);

  const target = crypto.getRandomValues(new Uint8Array(16));
  await transport.requestPath(target);

  assert.strictEqual(captured.length, 1);
  assert.ok(
    transport.pathRequests.has(toHex(target)),
    "timestamp recorded (Python Transport.path_requests)",
  );
  assert.ok(
    transport.inflightPathRequests.has(toHex(target)),
    "in-flight PR recorded (RNS 1.5.0 Transport.inflight_path_requests)",
  );
  assert.strictEqual(iface.opFreqDeque.length, 1, "outbound PR sampled");
});

test("requestPathAuto skips while a path is known", async () => {
  const transport = new TransportCore();
  /** @type {Packet[]} */ const captured = [];
  transport.broadcast = (/** @type {Packet} */ pkt) => captured.push(pkt);

  const target = crypto.getRandomValues(new Uint8Array(16));
  transport.routingTable.addOrUpdateRoute(target, {
    nextHop: target,
    hops: 1,
    viaInterface: null,
  });

  assert.strictEqual(await transport.requestPathAuto(target), false);
  assert.strictEqual(captured.length, 0, "known path → no request");
});

test("requestPathAuto enforces the PATH_REQUEST_MIN_INTERVAL_SECS minimum interval", async () => {
  const transport = new TransportCore();
  /** @type {Packet[]} */ const captured = [];
  transport.broadcast = (/** @type {Packet} */ pkt) => captured.push(pkt);

  const target = crypto.getRandomValues(new Uint8Array(16));
  // A request was sent 5 s ago (less than MI = 20 s).
  transport.pathRequests.set(toHex(target), Date.now() / 1000 - 5);

  assert.strictEqual(await transport.requestPathAuto(target), false);
  assert.strictEqual(captured.length, 0, "within MI → suppressed");

  // 25 s ago → allowed.
  transport.pathRequests.set(toHex(target), Date.now() / 1000 - 25);
  assert.strictEqual(await transport.requestPathAuto(target), true);
  assert.strictEqual(captured.length, 1, "past MI → request emitted");
});

test("the sweep culls path-request timestamps past the gate timeout", async () => {
  const transport = new TransportCore();
  const target = crypto.getRandomValues(new Uint8Array(16));
  transport.pathRequests.set(
    toHex(target),
    Date.now() / 1000 - (TransportCore.PATH_REQUEST_GATE_TIMEOUT_SECS + 10),
  );
  await transport._sweepTick();
  assert.strictEqual(
    transport.pathRequests.size,
    0,
    "stale timestamp culled (PATH_REQUEST_GATE_TIMEOUT_SECS)",
  );
});

test("the sweep culls in-flight path requests past the gate timeout", async () => {
  const transport = new TransportCore();
  const target = crypto.getRandomValues(new Uint8Array(16));
  transport.inflightPathRequests.set(
    toHex(target),
    Date.now() / 1000 - (TransportCore.PATH_REQUEST_GATE_TIMEOUT_SECS + 10),
  );
  await transport._sweepTick();
  assert.strictEqual(
    transport.inflightPathRequests.size,
    0,
    "stale in-flight PR culled (PATH_REQUEST_GATE_TIMEOUT_SECS)",
  );
});

test("a matching announce clears the in-flight path request for that destination", async () => {
  // RNS 1.5.0: announce receipt pops the destination from the in-flight
  // path-request table, so a later announce for the same dest is no longer
  // exempt from the held-announce hold.
  const transport = new TransportCore();
  const iface = new Interface();
  iface.online = true;
  iface.bitrate = 1000;
  transport.interfaces.add(iface);

  // Build a real, wire-valid announce (serialize + deserialize so the packet
  // the transport sees is exactly what a remote peer would send).
  const identity = await Identity.generate();
  /** @type {Packet[]} */ const captured = [];
  const layer = {
    broadcast: (pkt) => captured.push(pkt),
    useImplicitProof: true,
  };
  const dest = await Destination.IN(
    "inflight.clear",
    DestType.SINGLE,
    identity,
    layer,
  );
  const target = /** @type {Uint8Array} */ (dest.destinationHash);
  const targetHex = toHex(target);
  await dest.announce();
  const pkt = Packet.deserialize(captured[0].serialize());

  // Simulate an outstanding PR we sent for this destination.
  transport.inflightPathRequests.set(targetHex, Date.now() / 1000);
  transport.pathRequests.set(targetHex, Date.now() / 1000);

  await transport._handleAnnounce(pkt, iface);

  assert.ok(
    !transport.inflightPathRequests.has(targetHex),
    "in-flight PR cleared on matching announce",
  );
  // The egress MI-gate table is NOT cleared by announce receipt — only by the
  // sweep. So a re-request within MI is still suppressed.
  assert.ok(
    transport.pathRequests.has(targetHex),
    "egress MI-gate timestamp survives announce receipt",
  );
});

// --- RNS 1.6.0 path request stamps ------------------------------------------

import { readFileSync } from "node:fs";
import { concatBytes } from "../../src/utils/encoding.js";
import { stampValid } from "../../src/utils/stamps.js";

const stampedPrFixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/rns160-path-request.json", import.meta.url),
    "utf8",
  ),
);

const hexToBytes = (/** @type {string} */ hex) =>
  new Uint8Array(hex.match(/.{1,2}/g).map((b) => Number.parseInt(b, 16)));

/**
 * Builds a 64-byte stamped path request payload from the Python fixture,
 * retargeted at `dest` with a fresh tag (and optionally corrupted stamp).
 */
function stampedPrPayload(dest, { corrupt = false } = {}) {
  const p = new Uint8Array(64);
  p.set(/** @type {Uint8Array} */ (dest.destinationHash), 0);
  p.set(hexToBytes(stampedPrFixture.transportId), 16);
  p.set(crypto.getRandomValues(new Uint8Array(16)), 32); // fresh tag per call
  p.set(hexToBytes(stampedPrFixture.ext), 48);
  if (corrupt) p[50] ^= 0x01; // flip a bit in the stamp bytes (48+2)
  return p;
}

async function prTargetSetup() {
  const identity = await Identity.generate();
  const layer = new CapturingLayer();
  const dest = await Destination.IN(
    "lxmf.delivery",
    DestType.SINGLE,
    identity,
    /** @type {any} */ (layer),
  );
  const transport = new TransportCore();
  transport.bindLocalDestination(dest);
  const req = async (/** @type {Uint8Array} */ payload) =>
    new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.PLAIN,
      destinationHash: await transport._pathRequestDestHash(),
      contextByte: ContextType.NONE,
      payload,
    });
  return { dest, layer, transport, req };
}

test("a Python-stamped path request is answered like any other", async () => {
  const { dest, layer, transport, req } = await prTargetSetup();
  await transport._handlePathRequest(await req(stampedPrPayload(dest)), null);
  assert.strictEqual(layer.packets.length, 1, "stamped PR answered");
  assert.strictEqual(layer.packets[0].contextByte, ContextType.PATH_RESPONSE);
});

test("invalid PR stamps drop only under enforcement", async () => {
  // Non-enforced (upstream 1.6.0 default): a corrupted stamp still gets the
  // request answered — only logged.
  {
    const { dest, layer, transport, req } = await prTargetSetup();
    await transport._handlePathRequest(
      await req(stampedPrPayload(dest, { corrupt: true })),
      null,
    );
    assert.strictEqual(layer.packets.length, 1, "non-enforced: answered");
  }

  // Enforced: dropped, no response.
  {
    const originalEnforced = TransportCore.STAMPS_ENFORCED;
    TransportCore.STAMPS_ENFORCED = true;
    try {
      const { dest, layer, transport, req } = await prTargetSetup();
      await transport._handlePathRequest(
        await req(stampedPrPayload(dest, { corrupt: true })),
        null,
      );
      assert.strictEqual(layer.packets.length, 0, "enforced: dropped");
    } finally {
      TransportCore.STAMPS_ENFORCED = originalEnforced;
    }
  }
});

test("oversized and off-size path requests are protocol violations", async () => {
  const { dest, transport, req } = await prTargetSetup();
  /** @type {any[]} */
  const violations = [];
  const iface = {
    protocolViolation: (/** @type {string} */ msg) => {
      violations.push(msg);
      return null;
    },
  };
  // 65 bytes: over the 64-byte stamped maximum
  const big = new Uint8Array(65);
  big.set(/** @type {Uint8Array} */ (dest.destinationHash), 0);
  await transport._handlePathRequest(
    await req(big),
    /** @type {any} */ (iface),
  );
  // 40 bytes: neither 32, 48 nor 64
  const mid = new Uint8Array(40);
  mid.set(/** @type {Uint8Array} */ (dest.destinationHash), 0);
  await transport._handlePathRequest(
    await req(mid),
    /** @type {any} */ (iface),
  );
  assert.strictEqual(violations.length, 2, "both sizes flagged");
  assert.match(violations[0], /Excessive path request size/);
  assert.match(violations[1], /Invalid path request size/);
});

test("stamped emission appends a valid 16-byte extension at PR_VALUE", async () => {
  const transport = new TransportCore();
  /** @type {Packet[]} */ const captured = [];
  transport.broadcast = (/** @type {Packet} */ pkt) => captured.push(pkt);
  const originalStamp = TransportCore.STAMP_PATH_REQUESTS;
  const originalValue = TransportCore.PR_VALUE;
  try {
    TransportCore.STAMP_PATH_REQUESTS = true;
    TransportCore.PR_VALUE = 4.0; // keep mining instant
    const target = crypto.getRandomValues(new Uint8Array(16));
    await transport.requestPath(target);
    assert.strictEqual(captured.length, 1);
    const pkt = captured[0];
    assert.strictEqual(pkt.payload.length, 64, "48 + 16-byte stamp ext");
    const ext = pkt.payload.slice(48);
    assert.strictEqual(ext[0], 0xc1);
    assert.strictEqual(ext[1], 0x00);
    const material = concatBytes(
      pkt.payload.slice(0, 16),
      pkt.payload.slice(32, 48),
    );
    assert.strictEqual(
      await stampValid(ext.slice(2), 4.0, material),
      true,
      "stamp meets PR_VALUE",
    );
  } finally {
    TransportCore.STAMP_PATH_REQUESTS = originalStamp;
    TransportCore.PR_VALUE = originalValue;
  }
});
