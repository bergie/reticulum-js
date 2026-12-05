/**
 * Pins cheap RNS 1.6.1 stamp emission targets for announce- and path
 * request-heavy tests.
 *
 * RNS 1.6.1 emits destination-announce and path-request stamps by default
 * (`Transport.STAMP_DESTINATIONS` / `STAMP_PATH_REQUESTS`). The production
 * targets (`DESTINATION_VALUE` 25.0, `PR_VALUE` 15.8) take minutes per
 * destination to mine on the WebCrypto engine — upstream mines them in
 * background worker processes, we mine inline — so test files that emit
 * announces or path requests import this helper for side effect. The
 * emission flags themselves stay at their production defaults.
 *
 * Per-test blocks may still override any of these knobs (save and restore).
 */
import { TransportCore } from "../../src/transport/transport.js";

TransportCore.DESTINATION_VALUE = 8.0;
TransportCore.DESTINATION_COST = 7.5;
TransportCore.PR_VALUE = 8.0;
TransportCore.LR_COST = 8.0;
// The 1.6.2 enforcement defaults reject unstamped/under-stamped announces,
// path requests and link requests; these tests exercise plumbing, not stamp
// policy — the policy tests (announce-stamps, link_stamps, link_malformed)
// set their own knobs. Same for the 1.6.2 timebase-equivalent announce
// emission throttle: announce-heavy tests emit several announces per second
// on purpose.
TransportCore.STAMPS_ENFORCED = false;
TransportCore.LR_STAMPS_ENFORCED = false;
TransportCore.ALWAYS_STAMP_LINK_REQUESTS = false;
TransportCore.THROTTLE_TIMEBASE_ANNOUNCES = false;
