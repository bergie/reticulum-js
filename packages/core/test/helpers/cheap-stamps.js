/**
 * Pins cheap RNS 1.6.1+ stamp emission targets for announce- and path
 * request-heavy tests.
 *
 * RNS emits destination-announce and path-request stamps by default
 * (`Transport.STAMP_DESTINATIONS` / `STAMP_PATH_REQUESTS`). The production
 * targets (`DESTINATION_VALUE` 25.0, `PR_VALUE` 15.8) take minutes per
 * destination to mine on the WebCrypto engine — upstream mines them in
 * background worker processes, we mine inline — so test files that emit
 * announces or path requests import this helper for side effect. The
 * emission flags themselves stay at their production defaults.
 *
 * Per the house rule — production runs with the RNS 1.6.2 stamp defaults on,
 * test/CI generally off — this helper also pins the stamp *policy* knobs off
 * (enforcement, always-stamp link requests, the timebase emission throttle),
 * so the plumbing tests exercise their subject, not stamp policy. The
 * policy tests (announce-stamps, link_stamps, announce-timebase) set their
 * own knobs.
 *
 * The pins are module-level and persist: Bun runs a worker's test files in
 * one process with a shared module cache, so a restore hook would fire at
 * the first importing file's end and leave later files in the same worker
 * with production knobs (which then mine at 25.0 inline). Every test file
 * that needs specific knob values sets them itself; the shipped production
 * defaults are asserted in a fresh subprocess by announce-stamps.test.js,
 * which no in-process mutation can reach.
 *
 * Per-test blocks may still override any of these knobs (save and restore).
 */
import { TransportCore } from "../../src/transport/transport.js";

TransportCore.DESTINATION_VALUE = 8.0;
TransportCore.DESTINATION_COST = 7.5;
TransportCore.PR_VALUE = 8.0;
TransportCore.LR_COST = 8.0;
TransportCore.STAMPS_ENFORCED = false;
TransportCore.LR_STAMPS_ENFORCED = false;
TransportCore.ALWAYS_STAMP_LINK_REQUESTS = false;
TransportCore.THROTTLE_TIMEBASE_ANNOUNCES = false;
