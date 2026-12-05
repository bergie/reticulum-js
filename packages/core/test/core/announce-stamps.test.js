/**
 * RNS 1.6.0 announce stamps — receive-side conformance.
 *
 * The fixture announce in `fixtures/rns160-announce.json` was emitted by the
 * Python reference implementation (`./Reticulum/RNS`, 1.6.0) with destination stamps
 * enabled (target value 3.0, required cost 2.5, link cost 12.5). These tests
 * assert that `Identity.validateAnnounce` parses the 18-byte extension
 * payload exactly like the Python reference: stamp validated, app_data
 * stripped, fractional value and link cost surfaced — and that enforcement
 * and insufficient-value behavior match.
 *
 * @module test/core/announce-stamps.test
 */

import assert from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Identity } from "../../src/core/identity.js";
import { Packet, PacketType } from "../../src/core/packet.js";

const fixture = JSON.parse(
  readFileSync(
    new URL("../fixtures/rns160-announce.json", import.meta.url),
    "utf8",
  ),
);

const hexToBytes = (/** @type {string} */ hex) =>
  new Uint8Array(hex.match(/.{1,2}/g).map((b) => Number.parseInt(b, 16)));

/** Required announce stamp cost the Python emitter was configured with. */
const REQUIRED_COST = 2.5;

/** The Python-emitted stamped announce, wire bytes deserialized. */
function pythonStampedAnnounce() {
  const packet = Packet.deserialize(hexToBytes(fixture.wire));
  assert.equal(packet.packetType, PacketType.ANNOUNCE);
  return { packet };
}

test("parses a Python-reference stamped announce", async () => {
  const { packet } = pythonStampedAnnounce();
  const result = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    packet.payload,
    { requiredStampValue: REQUIRED_COST },
  );
  assert.ok(result, "announce validates");
  assert.strictEqual(result.stampValidated, true);
  assert.strictEqual(result.stamp.length, 14);
  assert.strictEqual(result.stampValue, fixture.recalledStampValue);
  assert.strictEqual(result.linkCost, fixture.linkCost);
  // Extension payload stripped — application sees its own app_data only.
  assert.strictEqual(
    new TextDecoder().decode(result.appData),
    fixture.appDataPlain,
  );
  assert.strictEqual(
    Buffer.from(packet.destinationHash).toString("hex"),
    fixture.destHash,
  );
});

test("default required value leaves an insufficient stamp in place", async () => {
  const { packet } = pythonStampedAnnounce();
  // Default required value (23.5) exceeds the emitted value (~4.6): the
  // announce is still accepted (no enforcement), but the stamp is flagged
  // unvalidated and the extension payload stays inside app_data.
  const result = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    packet.payload,
  );
  assert.ok(result, "announce still validates without enforcement");
  assert.strictEqual(result.stampValidated, false);
  assert.strictEqual(result.linkCost, null);
  const plain = new TextEncoder().encode(fixture.appDataPlain).length;
  assert.strictEqual(result.appData.length, plain + 18);
});

test("enforcement rejects announces below the required value", async () => {
  const { packet } = pythonStampedAnnounce();
  const result = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    packet.payload,
    { enforceStamps: true },
  );
  assert.strictEqual(result, null, "stamp below required value rejected");
});

test("a re-signed announce with an invalid stamp is detected", async () => {
  const { packet } = pythonStampedAnnounce();
  // The fixture carries the emitting identity's private key, so we can
  // re-sign a body whose stamp is corrupted — exercising the stamp-validity
  // path (not just the signature path).
  const identity = await Identity.fromPrivateKey(
    hexToBytes(fixture.identityPrivateKey),
  );
  assert.ok(identity, "fixture identity loads");
  // Announce body (context_flag unset): pub(64) name(10) random(10)
  // sig(64) app_data(incl. 18-byte ext payload).
  const payload = Uint8Array.from(packet.payload);
  const appData = payload.subarray(148);
  assert.strictEqual(appData.length, 18 + fixture.appDataPlain.length);
  const extStart = appData.length - 18;
  appData[extStart + 2] ^= 0x40; // corrupt one stamp byte
  const signedData = new Uint8Array(16 + 84 + appData.length);
  signedData.set(packet.destinationHash, 0);
  signedData.set(payload.subarray(0, 84), 16);
  signedData.set(appData, 100);
  const signature = await identity.sign(signedData);
  const tamperedBody = new Uint8Array(payload.length);
  tamperedBody.set(payload.subarray(0, 84), 0);
  tamperedBody.set(signature, 84);
  tamperedBody.set(appData, 148);
  const result = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    tamperedBody,
    { requiredStampValue: REQUIRED_COST },
  );
  assert.ok(result, "signature verifies over the tampered body");
  assert.strictEqual(result.stampValidated, false);
  assert.strictEqual(result.linkCost, null);
  // Enforced: rejected outright.
  const enforced = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    tamperedBody,
    { requiredStampValue: REQUIRED_COST, enforceStamps: true },
  );
  assert.strictEqual(enforced, null);
});

/**
 * Rebuilds the announce body with a mutation applied to the app_data (the
 * extension payload rides inside it) and a fresh Ed25519 signature from the
 * fixture identity — so signature verification passes and the mutation
 * specifically exercises the stamp-parsing logic.
 *
 * @param {(payload: Uint8Array) => void} mutate
 */
async function reSignedWith(mutate) {
  const { packet } = pythonStampedAnnounce();
  const identity = await Identity.fromPrivateKey(
    hexToBytes(fixture.identityPrivateKey),
  );
  assert.ok(identity, "fixture identity loads");
  const payload = Uint8Array.from(packet.payload);
  mutate(payload);
  const appData = payload.subarray(148);
  const signedData = new Uint8Array(16 + 84 + appData.length);
  signedData.set(packet.destinationHash, 0);
  signedData.set(payload.subarray(0, 84), 16);
  signedData.set(appData, 100);
  const signature = await identity.sign(signedData);
  const body = new Uint8Array(payload.length);
  body.set(payload.subarray(0, 84), 0);
  body.set(signature, 84);
  body.set(appData, 148);
  return { destinationHash: packet.destinationHash, body, payload };
}

test("unknown extension markers keep app_data untouched", async () => {
  const { destinationHash, contextFlag, body, payload } = await reSignedWith(
    (payload) => {
      payload[payload.length - 18] = 0xc2; // unknown marker
    },
  );
  const result = await Identity.validateAnnounce(
    destinationHash,
    contextFlag,
    body,
    { requiredStampValue: REQUIRED_COST },
  );
  assert.ok(result, "announce validates — extension treated as app_data");
  assert.strictEqual(result.stampValidated, false);
  assert.strictEqual(result.appData.length, body.length - 148);
});

test("extended-flag announces are not treated as stamped", async () => {
  const { destinationHash, contextFlag, body } = await reSignedWith(
    (payload) => {
      payload[payload.length - 1] |= 0x80; // anchor MSB: future format
    },
  );
  const result = await Identity.validateAnnounce(
    destinationHash,
    contextFlag,
    body,
    { requiredStampValue: REQUIRED_COST },
  );
  assert.ok(result, "announce validates — unknown extension format");
  assert.strictEqual(result.stampValidated, false);
});

test("enforcement rejects an unstamped announce with no app_data (no bypass)", async () => {
  // The enforcement gate must apply to *every* announce, not only ones whose
  // app_data is long enough to carry an extension payload — otherwise an
  // attacker sidesteps STAMPS_ENFORCED entirely by omitting app_data.
  const { packet } = pythonStampedAnnounce();
  const identity = await Identity.fromPrivateKey(
    hexToBytes(fixture.identityPrivateKey),
  );
  assert.ok(identity, "fixture identity loads");
  // Announce body with no app_data at all: pub(64) name(10) random(10) sig(64).
  const head = packet.payload.subarray(0, 84);
  const signedData = new Uint8Array(16 + 84);
  signedData.set(packet.destinationHash, 0);
  signedData.set(head, 16);
  const signature = await identity.sign(signedData);
  const body = new Uint8Array(148);
  body.set(head, 0);
  body.set(signature, 84);

  // Without enforcement: accepted, flagged unstamped.
  const lenient = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    body,
    { requiredStampValue: REQUIRED_COST },
  );
  assert.ok(lenient, "unstamped announce still validates without enforcement");
  assert.strictEqual(lenient.stampValidated, false);
  assert.strictEqual(lenient.stamp, null);

  // With enforcement: rejected, exactly like the Python reference
  // (validate_announce checks STAMPS_ENFORCED outside the app_data branch).
  const enforced = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    body,
    { requiredStampValue: REQUIRED_COST, enforceStamps: true },
  );
  assert.strictEqual(
    enforced,
    null,
    "unstamped announce must be rejected under enforcement",
  );
});

test("enforcement rejects an unstamped announce with short app_data", async () => {
  // Same bypass shape with a sub-extension-length app_data payload (< 18 B).
  const { packet } = pythonStampedAnnounce();
  const identity = await Identity.fromPrivateKey(
    hexToBytes(fixture.identityPrivateKey),
  );
  assert.ok(identity, "fixture identity loads");
  const appData = new TextEncoder().encode("short"); // 5 bytes < 18
  const head = packet.payload.subarray(0, 84);
  const signedData = new Uint8Array(16 + 84 + appData.length);
  signedData.set(packet.destinationHash, 0);
  signedData.set(head, 16);
  signedData.set(appData, 100);
  const signature = await identity.sign(signedData);
  const body = new Uint8Array(148 + appData.length);
  body.set(head, 0);
  body.set(signature, 84);
  body.set(appData, 148);

  const enforced = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    body,
    { requiredStampValue: REQUIRED_COST, enforceStamps: true },
  );
  assert.strictEqual(
    enforced,
    null,
    "short-app_data unstamped announce must be rejected under enforcement",
  );
});

// --- Emit side (RNS 1.6.0 destination stamps) -------------------------------

import { Destination, Direction } from "../../src/core/destination.js";
import { DestType } from "../../src/core/packet.js";
import { Persistor } from "../../src/storage/persistor.js";
import {
  MemoryStorageAdapter,
  StorageNamespace,
} from "../../src/storage/storage.js";
import { TransportCore } from "../../src/transport/transport.js";
import { bytesEqual, toHex } from "../../src/utils/encoding.js";
import { getStamper, setStamper } from "../../src/utils/stamper.js";
import { stampValue as referenceStampValue } from "../../src/utils/stamps.js";

test("stamped emission appends a valid extension payload", async () => {
  const identity = await Identity.generate();
  /** @type {any[]} */
  const captured = [];
  /** @type {any} */
  const fakeLayer = { broadcast: (pkt) => captured.push(pkt) };
  const dest = await Destination.IN(
    "stampedapp",
    DestType.SINGLE,
    identity,
    fakeLayer,
  );
  dest.setLinkCost(12.5);
  dest.appData = new TextEncoder().encode("js-stamped-announce");

  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  const originalValue = TransportCore.DESTINATION_VALUE;
  const originalCost = TransportCore.DESTINATION_COST;
  // This test announces the same destination twice within one second to
  // prove stamp reuse — pin off the 1.6.2 timebase throttle, which would
  // otherwise defer the second emission.
  const originalThrottle = TransportCore.THROTTLE_TIMEBASE_ANNOUNCES;
  TransportCore.THROTTLE_TIMEBASE_ANNOUNCES = false;
  try {
    // Cheap values so mining stays instant; targets floor at
    // DESTINATION_VALUE, required cost at DESTINATION_COST.
    TransportCore.DESTINATION_VALUE = 4.0;
    TransportCore.DESTINATION_COST = 3.5;
    TransportCore.STAMP_DESTINATIONS = true;
    // Lower the destination's own target too — the effective emission target
    // is max(destination target, DESTINATION_VALUE), and the unconfigured
    // default (DESTINATION_COST = 23.5 bits) takes ~minutes to mine.
    dest.setStampValue(4.0);
    await dest.announce();
    assert.strictEqual(captured.length, 1, "announce went on air");

    const packet = captured[0];
    const result = await Identity.validateAnnounce(
      packet.destinationHash,
      packet.contextFlag,
      packet.payload,
      { requiredStampValue: 3.5 },
    );
    assert.ok(result, "self-emitted announce validates");
    assert.strictEqual(result.stampValidated, true);
    assert.strictEqual(result.stamp.length, 14);
    assert.ok(result.stampValue >= 4.0, "stamp meets the emission target");
    assert.strictEqual(result.linkCost, 12.5);
    assert.strictEqual(
      new TextDecoder().decode(result.appData),
      "js-stamped-announce",
    );

    // Stamps are one-shot: a second announce reuses the same stamp bytes.
    await dest.announce();
    assert.strictEqual(captured.length, 2);
    const first = await Identity.validateAnnounce(
      captured[0].destinationHash,
      captured[0].contextFlag,
      captured[0].payload,
      { requiredStampValue: 3.5 },
    );
    const second = await Identity.validateAnnounce(
      captured[1].destinationHash,
      captured[1].contextFlag,
      captured[1].payload,
      { requiredStampValue: 3.5 },
    );
    assert.deepStrictEqual(first.stamp, second.stamp);
  } finally {
    TransportCore.STAMP_DESTINATIONS = originalStamp;
    TransportCore.DESTINATION_VALUE = originalValue;
    TransportCore.DESTINATION_COST = originalCost;
  }
});

test("ensureStamp mines through the installed engine, not the main thread", async () => {
  const identity = await Identity.generate();
  /** @type {any[]} */
  const captured = [];
  const fakeLayer = { broadcast: (pkt) => captured.push(pkt) };
  const dest = await Destination.IN(
    "enginedapp",
    DestType.SINGLE,
    identity,
    fakeLayer,
  );

  // Spy engine: records every generateStamp dispatch and delegates to the
  // real WebCrypto engine. Regression guard for the ensureStamp → engine
  // migration: announce stamp mining must run through the engine seam (so
  // worker-thread engines mine off the main thread) — and must pass the
  // announce options explicitly (expandRounds 0: the Python workblock for
  // announces is the raw material; size 14: `Identity.STAMPLENGTH`).
  const real = getStamper();
  /** @type {{ cost: number, options: any }[]} */
  const dispatches = [];
  setStamper({
    ...real,
    async generateStamp(messageId, stampCost, expandRoundsOrOptions) {
      dispatches.push({ cost: stampCost, options: expandRoundsOrOptions });
      return real.generateStamp(messageId, stampCost, expandRoundsOrOptions);
    },
  });

  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  const originalValue = TransportCore.DESTINATION_VALUE;
  try {
    TransportCore.DESTINATION_VALUE = 4.0;
    TransportCore.STAMP_DESTINATIONS = true;
    dest.setStampValue(4.0);
    await dest.announce();

    assert.strictEqual(
      dispatches.length,
      1,
      "ensureStamp must dispatch exactly one engine generateStamp",
    );
    assert.strictEqual(dispatches[0].cost, 4.0);
    // expandRounds must be 0 for announce stamps — the engine's default
    // (3000 rounds) would build a workblock no validator accepts.
    assert.deepStrictEqual(dispatches[0].options, {
      expandRounds: 0,
      size: 14,
    });

    // The stored value is the fractional 8.8 one from `Stamps.stamp_value`
    // parity, computed over the raw material (the announce workblock).
    const material = await dest.stampMaterial();
    const expected = await referenceStampValue(material, dest._stamp);
    assert.strictEqual(dest._stampValue, expected);
    assert.ok(dest._stampValue >= 4.0, "stamp meets the emission target");
    assert.strictEqual(captured.length, 1, "announce went on air");
  } finally {
    setStamper(null);
    TransportCore.STAMP_DESTINATIONS = originalStamp;
    TransportCore.DESTINATION_VALUE = originalValue;
  }
});

test("stamping can be disabled — unstamped announce emission", async () => {
  // RNS 1.6.1 enables destination stamping by default (upstream
  // `STAMP_DESTINATIONS = True`); this test exercises the opt-out.
  const identity = await Identity.generate();
  /** @type {any[]} */
  const captured = [];
  /** @type {any} */
  const fakeLayer = { broadcast: (pkt) => captured.push(pkt) };
  const dest = await Destination.IN(
    "plainapp",
    DestType.SINGLE,
    identity,
    fakeLayer,
  );
  dest.setLinkCost(12.5);
  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  try {
    TransportCore.STAMP_DESTINATIONS = false;
    await dest.announce();
    assert.strictEqual(captured.length, 1);
    const packet = captured[0];
    const result = await Identity.validateAnnounce(
      packet.destinationHash,
      packet.contextFlag,
      packet.payload,
    );
    assert.ok(result, "unstamped announce validates");
    assert.strictEqual(result.stampValidated, false);
    assert.strictEqual(result.stamp, null);
    assert.strictEqual(result.linkCost, null);
    assert.strictEqual(result.appData, null);
  } finally {
    TransportCore.STAMP_DESTINATIONS = originalStamp;
  }
});

test("shipped stamp defaults are the RNS 1.6.2 values (fresh process)", async () => {
  // Under runners that share one process across test files (bun), import-time
  // mutations of the class knobs from other files make an in-process default
  // assertion unreliable. The shipped defaults are read in a fresh subprocess.
  // The spawn form is runtime-specific: Node takes `--input-type=module -e`,
  // Bun takes `-e`, Deno reads the program from stdin (`run -`).
  const { execFileSync } = await import("node:child_process");
  const code = [
    'import { TransportCore } from "./src/transport/transport.js";',
    "console.log(JSON.stringify({",
    "  stampDestinations: TransportCore.STAMP_DESTINATIONS,",
    "  stampPathRequests: TransportCore.STAMP_PATH_REQUESTS,",
    "  stampsEnforced: TransportCore.STAMPS_ENFORCED,",
    "  lrStampsEnforced: TransportCore.LR_STAMPS_ENFORCED,",
    "  alwaysStampLinkRequests: TransportCore.ALWAYS_STAMP_LINK_REQUESTS,",
    "  destinationValue: TransportCore.DESTINATION_VALUE,",
    "  destinationCost: TransportCore.DESTINATION_COST,",
    "  prValue: TransportCore.PR_VALUE,",
    "  lrCost: TransportCore.LR_COST,",
    "}));",
  ].join("\n");
  /** @type {string[]} */
  let args;
  if (globalThis.Deno) {
    args = ["run", "--allow-read", "--quiet", "-"];
  } else if (globalThis.Bun) {
    args = ["-e", code];
  } else {
    args = ["--input-type=module", "-e", code];
  }
  const stdout = execFileSync(process.execPath, args, {
    cwd: import.meta.dirname + "/../..",
    input: globalThis.Deno ? code : undefined,
    encoding: "utf8",
  });
  const defaults = JSON.parse(stdout);
  assert.strictEqual(defaults.stampDestinations, true);
  assert.strictEqual(defaults.stampPathRequests, true);
  // RNS 1.6.2: enforcement on, link requests stamped even without a cost.
  assert.strictEqual(defaults.stampsEnforced, true);
  assert.strictEqual(defaults.lrStampsEnforced, true);
  assert.strictEqual(defaults.alwaysStampLinkRequests, true);
  assert.strictEqual(defaults.destinationValue, 25.0);
  assert.strictEqual(defaults.destinationCost, 23.5);
  assert.strictEqual(defaults.prValue, 15.8);
  assert.strictEqual(defaults.lrCost, 12.5);
});

test("committed JS-emitted fixture stays Python-identical", async () => {
  // The wire bytes in fixtures/rns160-announce-js-emitted.json were validated
  // by the Python 1.6.0 reference (validate_announce accepted, stamp value
  // 4.69921875, link cost 12.5, app_data 'js-roundtrip' recalled). Any change
  // to our ext-payload emission must keep these bytes' semantics stable.
  const emitted = JSON.parse(
    readFileSync(
      new URL("../fixtures/rns160-announce-js-emitted.json", import.meta.url),
      "utf8",
    ),
  );
  const packet = Packet.deserialize(hexToBytes(emitted.wire));
  const result = await Identity.validateAnnounce(
    packet.destinationHash,
    packet.contextFlag,
    packet.payload,
    { requiredStampValue: 3.5 },
  );
  assert.ok(result, "committed fixture validates");
  assert.strictEqual(result.stampValidated, true);
  assert.strictEqual(result.stampValue, 4.69921875);
  assert.strictEqual(result.linkCost, 12.5);
  assert.strictEqual(new TextDecoder().decode(result.appData), "js-roundtrip");
});

// --- Stamp persistence (Python `storage/stamps/*.dstamp` parity) ------------

/**
 * A fake interface layer wired with a real {@link Persistor} over the given
 * adapter — the same shape a `Reticulum` instance exposes to `Destination`
 * (`broadcast` + `persistor`).
 * @param {MemoryStorageAdapter} adapter
 */
function persistorLayer(adapter) {
  return {
    broadcast: () => {},
    persistor: new Persistor({
      adapter,
      knownDestinations: new Map(),
      knownRatchets: new Map(),
    }),
  };
}

test("ensureStamp persists the freshly mined stamp immediately", async () => {
  const identity = await Identity.generate();
  const adapter = new MemoryStorageAdapter();
  const dest = await Destination.IN(
    "persistapp",
    DestType.SINGLE,
    identity,
    persistorLayer(adapter),
  );

  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  const originalValue = TransportCore.DESTINATION_VALUE;
  try {
    TransportCore.STAMP_DESTINATIONS = true;
    TransportCore.DESTINATION_VALUE = 4.0;
    dest.setStampValue(4.0);
    assert.ok(await dest.ensureStamp(), "stamp held");

    // Written eagerly (not debounced) the moment mining completed — a crash
    // right after the first announce must not lose the proof-of-work.
    const bytes = await adapter.get(
      StorageNamespace.STAMPS,
      toHex(dest.destinationHash),
    );
    assert.ok(bytes, "stamp record written to the storage adapter");
  } finally {
    TransportCore.STAMP_DESTINATIONS = originalStamp;
    TransportCore.DESTINATION_VALUE = originalValue;
  }
});

test("a restarted destination loads the persisted stamp instead of re-mining", async () => {
  const identity = await Identity.generate();
  const adapter = new MemoryStorageAdapter();
  const target = 4.0;

  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  const originalValue = TransportCore.DESTINATION_VALUE;
  const real = getStamper();
  /** @type {{ cost: number }[]} */
  const dispatches = [];
  setStamper({
    ...real,
    async generateStamp(messageId, stampCost, options) {
      dispatches.push({ cost: stampCost });
      return real.generateStamp(messageId, stampCost, options);
    },
  });
  try {
    TransportCore.STAMP_DESTINATIONS = true;
    TransportCore.DESTINATION_VALUE = target;

    // First boot: mine and persist.
    const dest = await Destination.IN(
      "boatapp",
      DestType.SINGLE,
      identity,
      persistorLayer(adapter),
    );
    dest.setStampValue(target);
    assert.ok(await dest.ensureStamp());
    assert.strictEqual(dispatches.length, 1, "first boot mines once");

    // Restart: same identity + name (same destination hash), fresh
    // Destination instance over the same storage adapter.
    const restarted = await Destination.IN(
      "boatapp",
      DestType.SINGLE,
      identity,
      persistorLayer(adapter),
    );
    restarted.setStampValue(target);
    assert.ok(await restarted.ensureStamp());
    assert.strictEqual(dispatches.length, 1, "restart must load, not re-mine");
    assert.ok(bytesEqual(restarted._stamp, dest._stamp));
    assert.strictEqual(restarted._stampValue, dest._stampValue);
    assert.ok(restarted._stampValue >= target);
  } finally {
    setStamper(null);
    TransportCore.STAMP_DESTINATIONS = originalStamp;
    TransportCore.DESTINATION_VALUE = originalValue;
  }
});

test("a persisted stamp below a raised target regenerates", async () => {
  const identity = await Identity.generate();
  const adapter = new MemoryStorageAdapter();

  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  const originalValue = TransportCore.DESTINATION_VALUE;
  try {
    TransportCore.STAMP_DESTINATIONS = true;
    TransportCore.DESTINATION_VALUE = 4.0;

    const dest = await Destination.IN(
      "raisetarget",
      DestType.SINGLE,
      identity,
      persistorLayer(adapter),
    );
    dest.setStampValue(4.0);
    assert.ok(await dest.ensureStamp());
    const cheapStamp = dest._stamp;

    // Operator raises the emission target *above the achieved value* (a
    // low-target stamp often overshoots, so 4.0→6.0 alone wouldn't force
    // regeneration): the stored stamp no longer meets the requirement, so
    // the next boot regenerates (Python reload semantics).
    const raised = dest._stampValue + 2.0;
    TransportCore.DESTINATION_VALUE = raised;
    const restarted = await Destination.IN(
      "raisetarget",
      DestType.SINGLE,
      identity,
      persistorLayer(adapter),
    );
    restarted.setStampValue(raised);
    assert.ok(await restarted.ensureStamp());
    assert.ok(restarted._stampValue >= raised, "regenerated at the new target");
    assert.ok(!bytesEqual(restarted._stamp, cheapStamp));
  } finally {
    TransportCore.STAMP_DESTINATIONS = originalStamp;
    TransportCore.DESTINATION_VALUE = originalValue;
  }
});

test("concurrent ensureStamp callers share one generation", async () => {
  const identity = await Identity.generate();
  const dest = await Destination.IN(
    "racingapp",
    DestType.SINGLE,
    identity,
    persistorLayer(new MemoryStorageAdapter()),
  );

  const originalStamp = TransportCore.STAMP_DESTINATIONS;
  const originalValue = TransportCore.DESTINATION_VALUE;
  const real = getStamper();
  /** @type {number} */
  let dispatches = 0;
  setStamper({
    ...real,
    async generateStamp(messageId, stampCost, options) {
      dispatches++;
      return real.generateStamp(messageId, stampCost, options);
    },
  });
  try {
    TransportCore.STAMP_DESTINATIONS = true;
    TransportCore.DESTINATION_VALUE = 4.0;
    dest.setStampValue(4.0);

    // Periodic re-announce loop racing a direct announce: one mining search,
    // Python `stamp_generation_lock` semantics — not three.
    const results = await Promise.all([
      dest.ensureStamp(),
      dest.ensureStamp(),
      dest.ensureStamp(),
    ]);
    assert.strictEqual(dispatches, 1, "exactly one mining dispatch");
    for (const r of results) assert.strictEqual(r, true);
  } finally {
    setStamper(null);
    TransportCore.STAMP_DESTINATIONS = originalStamp;
    TransportCore.DESTINATION_VALUE = originalValue;
  }
});
