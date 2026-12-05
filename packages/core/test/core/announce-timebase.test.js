import "../helpers/cheap-stamps.js";
/**
 * The RNS 1.6.2 timebase-equivalent announce emission throttle (Python
 * `Destination._announce`): a non-path-response announce whose whole-second
 * timebase is not newer than the destination's last emission is deferred
 * once by 2.5 s, and a further emission while one is already waiting is
 * dropped. Transit relays order path table replacements by the timebase, so
 * a same-second announce is useless airtime.
 *
 * This file tests the throttle with the knob at its production default
 * (`TransportCore.THROTTLE_TIMEBASE_ANNOUNCES = true`); the helper import
 * pins it off for the other suites.
 */
import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { Destination } from "../../src/core/destination.js";
import { Identity } from "../../src/core/identity.js";
import { DestType } from "../../src/core/packet.js";
import { TransportCore } from "../../src/transport/transport.js";

// The cheap-stamps helper pins the throttle off for announce-heavy suites;
// this file is the one place that tests the throttle itself. Restore the
// pre-file value in `after` so the re-enable does not leak into later files
// sharing this worker (under Node's per-file processes this is a no-op).
const originalThrottle = TransportCore.THROTTLE_TIMEBASE_ANNOUNCES;
TransportCore.THROTTLE_TIMEBASE_ANNOUNCES = true;
after(() => {
  TransportCore.THROTTLE_TIMEBASE_ANNOUNCES = originalThrottle;
});

/** Reads the whole-second timebase out of an announce payload's random_hash. */
function timebaseOf(packet) {
  // payload = pub(64) ‖ name_hash(10) ‖ random_hash(10) ‖ …; random_hash[5:10]
  // is the big-endian uint40 emission second (§4.1).
  const randomHash = packet.payload.subarray(64 + 10, 64 + 10 + 10);
  let seconds = 0;
  for (const byte of randomHash.subarray(5, 10)) seconds = seconds * 256 + byte;
  return seconds;
}

test("a same-second announce is deferred once, then emitted with a newer timebase", async () => {
  assert.strictEqual(TransportCore.THROTTLE_TIMEBASE_ANNOUNCES, true);
  const identity = await Identity.generate();
  /** @type {any[]} */
  const captured = [];
  /** @type {any} */
  const fakeLayer = { broadcast: (pkt) => captured.push(pkt) };
  const dest = await Destination.IN(
    "throttled",
    DestType.SINGLE,
    identity,
    fakeLayer,
  );

  await dest.announce();
  assert.strictEqual(captured.length, 1, "the first announce goes out at once");
  const firstTimebase = timebaseOf(captured[0]);
  assert.strictEqual(dest.announceTimebase, firstTimebase);

  // The same-second precondition is not guaranteed on wall clock alone — an
  // announce that lands near a second boundary would already be in the next
  // second. Force the destination's timebase to the current second so the
  // next emission is deterministically timebase-equivalent.
  dest.announceTimebase = Math.floor(Date.now() / 1000);

  // A second announce in the same wall-clock second is deferred: nothing is
  // emitted immediately, and the deferred emission lands ~2.5 s later with a
  // strictly newer timebase.
  await dest.announce();
  assert.strictEqual(
    captured.length,
    1,
    "the same-second announce is deferred",
  );
  await new Promise((r) => setTimeout(r, 3000));
  assert.strictEqual(captured.length, 2, "the deferred announce is emitted");
  const secondTimebase = timebaseOf(captured[1]);
  assert.ok(
    secondTimebase > firstTimebase,
    "the deferred announce carries a newer timebase",
  );
  assert.strictEqual(dest.announceTimebase, secondTimebase);
  assert.strictEqual(dest._timebaseDeferredWaiting, false);
});

test("an emission while a deferred announce is already waiting is dropped", async () => {
  const identity = await Identity.generate();
  /** @type {any[]} */
  const captured = [];
  /** @type {any} */
  const fakeLayer = { broadcast: (pkt) => captured.push(pkt) };
  const dest = await Destination.IN(
    "throttled2",
    DestType.SINGLE,
    identity,
    fakeLayer,
  );

  await dest.announce();
  assert.strictEqual(captured.length, 1);
  // Force the same-second precondition deterministically (see the note above).
  dest.announceTimebase = Math.floor(Date.now() / 1000);
  await dest.announce(); // deferred, waiting
  await dest.announce(); // dropped: one deferral is already in flight
  assert.strictEqual(captured.length, 1, "nothing new on air while waiting");
  assert.strictEqual(dest._timebaseDeferredWaiting, true);

  await new Promise((r) => setTimeout(r, 3000));
  // Exactly one deferred emission lands; the dropped one is gone for good.
  assert.strictEqual(captured.length, 2);
  assert.strictEqual(dest._timebaseDeferredWaiting, false);
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(
    captured.length,
    2,
    "the dropped announce is not sent later",
  );
});
