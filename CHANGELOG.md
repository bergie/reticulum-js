# Changelog

## [Unreleased]

## [0.11.0] - 2026-12-05
### Added
- **core**: `TransportCore.recallAnnounceAppData(destinationHash)` recalls the app_data of the last-heard announce for a destination (or `null`) — the documented path for protocol code that reads announce metadata, such as the RFed §2 announce app_data a device needs (stamp cost, protocol version, backup flag).
### Changed
- **core**: Test-suite portability across the two runners: Bun runs a worker's test files in one shared process, so the `cheap-stamps` helper's import-time knob pins leaked into the stamp-policy tests (which assert the RNS 1.6.2 production defaults) and the `announce-timebase` re-enable leaked into announce-heavy tests, depending on file order. The helper's pins are now module-level and persist for the worker (documented); the policy tests set their own knob values explicitly, and the shipped production defaults are asserted in a fresh subprocess (`announce-stamps.test.js`), which no in-process mutation can reach. The `@reticulum/rngit` suite imports the helper too — with `ALWAYS_STAMP_LINK_REQUESTS` on, its loopback links each mine an LR stamp (~200–400 ms inline), which under CI's 2-core runners pushed the loopback git tests past the 5 s per-test timeout.
- **core**: **RNS 1.6.2 parity** (upstream `./Reticulum` at `88bbf939`): the stamp enforcement and always-stamp defaults now match upstream — `TransportCore.STAMPS_ENFORCED = true`, `LR_STAMPS_ENFORCED = true` (unstamped or under-stamped announces, path requests and link requests are dropped/rejected), and `ALWAYS_STAMP_LINK_REQUESTS = true` (a link request is stamped at `LR_COST` even when the destination announced no cost). The machinery itself (announce/PR/LR enforcement, detached non-expanded workblock stamps at `expandRounds: 0`, LR stamp validation) already matched 1.6.0/1.6.1 behavior; only the defaults lagged. Interface discovery stamps moved to the universal non-expanded workblock on emission (`WORKBLOCK_EXPAND_ROUNDS` 20 → 0, with the legacy 20-round form kept as the ingress fallback for the 1.6.2 → 1.6.3 transition window, as upstream does). New: the RNS 1.6.2 timebase-equivalent announce emission throttle — a non-path-response announce whose whole-second timebase is not newer than the destination's last emission is deferred once by 2.5 s and dropped if still in the same second (`Destination.announceTimebase`; knob `TransportCore.THROTTLE_TIMEBASE_ANNOUNCES`, mirroring the class-attribute knob pattern). Also verified against the 1.6.2 diff: the Resource registration-ordering race fix upstream needed is already the JS order (register the outgoing resource before sending the advertisement).
- **core**: JS-specific transports without a Python reference counterpart now report a hardware MTU for link MTU discovery: the WebRTC interface carries the fixed `WEBRTC_HW_MTU` (65536 — the WebRTC spec's minimum `RTCDataChannel.maxMessageSize` guaranteed by all modern browsers and werift, far above the protocol MTU since each unchunked data-channel message carries one RNS packet), and the HTTP POST client adopts the server-advertised per-packet ceiling (`max_packet_bytes`) as its `hwMtu` at registration, defaulting to the shared 500-byte conservative value.
- **rfed**: **Port to the RFed standard, version 3** (`../RFed/spec/RFed.md` — the standard of the new-version node; work doc #53). Phase 1 covers §2, §3, §4 and §10: one `rfed.link` destination per node with the §2 announce app_data `[name, cost|nil, version 3, backup]`; a hello-gated link session (§3.1–3.2: `no_identity`/`no_hello` refusals, one caller per link, the six-list hello answer, live-delivery link takeover); channels end to end (§4: subscribe with the wake flag, publish with a stamp made and kept under a derived id `first-16-bytes(SHA-256(channel ‖ post))`, the Channel Fanout, pull pages that ride Resources and leave the queue only when proven); Forget me (§3.6); and the §10 limits and expiry (30-day hello-renewed subscriptions, 7-day queue entries, 256/1024-tier queues, 1,000,000-byte posts, 180-day id memory outside the storage limit). The stamp validity semantics now follow §4.2 (`value >= cost - flexibility`, a missing stamp worth 0) and the default tier asks no stamp until the operator sets a cost (item 15).
- **rfed**: **Removed the v1 wire surface.** The split destinations (`rfed.channel.*`, `rfed.notify*`, `rfed.node`), the `rfed.delivery` inbox and presence-TTL fanout, `/rfed/offer`+`/rfed/get` manifest polling (`FedSync`, `sync.js`), node-arranged backup failover (`/rfed/backup/push`, `primaryNode`/`secondaryNodes`/`ownerOfflineSecs`), the notify registry (`NotifyRegistry`), the `BlobStore` (random ids, stamp-stripped) and the pull error codes `0xF0`/`0xF4` are gone. `RFedClient` is now the v3 device side: one link, identify, `/hello`, subscribe/publish/pull/forget. Distros (§5), wakes (§6), backup (§7), the LXMF propagation node (§8), node peer sync (§9) and the §11 transition follow in later phases; until then a silent hello is refused `no_backup` and the wake flag is recorded but not acted on.
- **rfed**: `@reticulum/core`: `TransportCore.recallAnnounceAppData(destinationHash)` recalls the app_data of the last-heard announce — the documented way to read the §2 announce metadata a device needs (stamp cost, protocol version, backup flag).
- **node**: The rfed runner (`src/cli/rfed.js`) now drives the RFed v3 node (`@reticulum/rfed` 0.11, work doc #53): the three v3 stores (`itemStore`, `subscriptions`, `deferred`) persist through the rewritten `src/storage/rfed.js` (`items/<id_hex>.bin` + `items.meta.rmp` + the two `*.rmp` tables, stamps and arrival times preserved), the announce and its 6-hour cadence are the node's own, and the maintenance tick persists expiry counts. The v1-only levers are gone (`--sync-peer`/`--from-static-only`/`--sync-tick-interval` and the backup-failover flags `--primary-node`/`--secondary-node`/`--owner-offline-secs`/`--trusted-backup-peer`/`--backup-interval`, with the `/rfed/backup/push` protocol behind them), `--stamp-cost` now defaults to 0 (no stamp asked until the operator sets one, RFed §10 item 15), and `--announce-interval-min`/`--no-announce-at-start` are new. Node peer sync (§9) and the §11 transition are not wired into the runner yet.
### Fixed
- **core**: The announce-timebase throttle tests forced the same-second precondition deterministically: two announces could straddle a wall-clock second boundary (announce mining time varies), making "the next emission is deferred" depend on timing. Also portable across the runners: the shipped-defaults subprocess probe adapts its spawn form per runtime (Node `--input-type=module -e`, Bun `-e`, Deno stdin), and core's `test:deno` script grants `--allow-run` for it.
- **core**: `@reticulum/lxmf`: the `/offer` "rejects an invalid peering key" test now uses an all-zero key (stamp value 0, below any cost) — a random 32-byte key met a peering cost of 8 by chance (~2^-8), making the test a lottery that CI's Node run lost (`true !== 243`).
- **core**: De-flaked the transport test suite (test-only): tests that waited a fixed `setTimeout` sleep for an async chain — a WebCrypto hash, a peer transport's routing, a Resource assembly, the pending-REQUEST registration — now wait on the actual condition (`PacketReceipt.whenSettled()`, or a shared `waitFor` poll helper in `test/helpers/wait-for.js`), and the §6.7 keepalive watchdog tests use a cadence with real margin over the fixed 1 Hz tick. A fixed sleep races the very chain it waits for and failed intermittently when the whole suite ran in parallel under CPU contention (observed in `path_request`, `request_response`, `proof`, `resource`, `link_spec`).
- **core**: The responder now clamps an incoming LINKREQUEST's signalled MTU to what its receiving interface can actually carry, matching the Python `Transport.inbound` branch for link requests to local destinations: the trailer is rewritten to the interface `hwMtu` when that is below the proposal, and stripped entirely (from payload and raw, as upstream's relay branch does) when the interface reports no hardware MTU — the link then falls back to the protocol MTU (500) on both ends. Previously the JS responder adopted any signalled MTU as-is, so a remote proposing an MTU larger than the local interface could carry established links that drop oversized link traffic. `Link.accept` now reads the MTU/mode through the new Python-parity statics (`Link.mtuFromLrPacket`/`Link.modeFromLrPacket`), and `Link.clampLrMtu` is applied by `TransportCore._routeIncomingPacket` before the destination sees the request (the JS node is leaf-only, so the reference's onward-relay clamp has no equivalent to port).
- **lxmf**: The `/offer` "rejects an invalid peering key" test now uses an all-zero key (stamp value 0, below any cost): a random 32-byte key met a peering cost of 8 by chance (~2^-8), making the test a lottery that failed intermittently (`true !== 243`).
- **rfed**: The JSR publish dry-run panicked inside Deno's slow-types checker on `src/client.js`: the `_channel` JSDoc carried an `import("@reticulum/core")` reference nested two brace levels deep inside `Promise<{ … }>`, and Deno's type rewrite emitted the specifier change twice for that one occurrence (`Text changes were overlapping`). The nested inline type is now a top-level `ChannelEntry` typedef, and no other rfed source nests an `import()` beyond one level.
- **node**: AutoInterface and its spawned peer interfaces now report their hardware MTU for link MTU discovery: the parent carries the Python reference's fixed `AutoInterface.HW_MTU` (1196, `FIXED_MTU = True`) and each `AutoInterfacePeer` inherits it, so a JS node initiates links over the local mesh proposing 1196 bytes instead of always falling back to the protocol MTU (500). The HTTP POST server likewise reports its enforced `maxPacketBytes` ceiling as the interface `hwMtu` (a no-op at the default 500, an upgrade when configured higher) and spawned peers inherit it, with the HTTP exchange client adopting the server-advertised `max_packet_bytes`. Together with the TCP, Local and Backbone interfaces (0.10.0) this covers every packages/node transport that reports a hardware MTU — matching the Python reference, where `UDPInterface` deliberately signals none.

## [0.10.2] - 2026-11-24
### Added
- **core**: Destination announce stamp persistence (Python-parity follow-up to the RNS 1.6.0 stamp work): the one-shot 14-byte announce stamp a `Destination` mines at its emission target is now stored through the storage adapter immediately after mining (`stamps` namespace, msgpack `{v, stamp, value, generated}` — the same record `Stamps.store_destination_stamp` writes under Python's `storage/stamps/*.dstamp`), and re-loaded — with full re-validation of record version, stamp length and fractional value against the current target (`Stamps.load_destination_stamp` semantics) — before any regeneration. `Destination.ensureStamp` consults the owning `Reticulum`'s persistor via the new `Persistor.loadDestinationStamp`/`storeDestinationStamp` pair; no API change and no configuration change, so every stack already passing a `storageAdapter` gets "slow first boot, free after" on upgrade instead of re-mining every stamped destination on restart (at the RNS 1.6.1 default `DESTINATION_VALUE` 25.0 that is minutes of proof-of-work per destination per boot). Stacks without an adapter keep memory-only stamps. Records are written eagerly rather than debounced so an ungraceful crash right after the first announce cannot lose the just-mined proof-of-work, and concurrent `ensureStamp` callers now share one generation (Python `Destination.stamp_generation_lock`), so the periodic re-announce loop racing a direct announce no longer double-mines a multi-minute search.

## [0.10.1] - 2026-11-24
### Added
- **wasm-stamper**: Initial release: opt-in WASM proof-of-work stamp engine (`useWasmStamper()`) for reticulum-js, built on hash-wasm's WebAssembly SHA-256 with `save()`/`load()` midstate cloning. Workblock builds run ~10× faster than the WebCrypto default engine (WASM HMAC-SHA256 HKDF instead of ~15 000 async `importKey`/`sign` calls per 3000-round build) and stamp-search trials ~300× faster (only the 32-byte stamp is hashed per trial against a saved midstate, instead of re-hashing the entire 750 KiB workblock). One-shot hashing and validation stay on native `crypto.subtle`, which absorbs large workblocks faster than WASM — keeping receivers fast. Workblocks are byte-identical to the WebCrypto default engine and the Python `LXMF.LXStamper` reference, stamps cross-validate with every engine, and stamp generation never touches `crypto.subtle` (only `crypto.getRandomValues`), so it works outside Secure Contexts too. The engine yields to the event loop on an ~8 ms wall-clock budget so long stamping never blocks the UI for more than about a half-frame, and its yield channel is unref'd so it never holds a host process open at exit.
### Changed
- **core**: The engine-seam `generateStamp` accepts a `GenerateStampOptions` object as its third argument (`expandRounds`, `size`, `signal` — mirroring Python `Stamps.generate_stamp`) alongside the historical positional `expandRounds` number, which is still dispatched to engines unchanged. Costs are interpreted on the fractional 8.8 fixed-point TAB grid (`RNS/Stamps.py` `target_from_cost`); at whole-number costs the trial boundary is byte-identical to the historical `2^(256 - cost)` threshold, so existing integer-bit callers (LXMF message/peering/PN stamps, rfed channel stamps, discovery) mine identical targets with unchanged `value >= cost` semantics and needed no code changes. The wrapper now rejects out-of-range costs up front like `Stamps.generate_stamp` (negative or above `STAMP_COST_CAP`) and resolves to `null` when a supplied `AbortSignal` is aborted. The fractional fixed-point machinery (mantissa table `TAB`, cost helpers, `targetFromCost`/`targetFromFp`) moved from `utils/stamps.js` into the engine seam `utils/stamper.js` and is re-exported under the historical names, so engine implementations derive byte-compatible trial targets from that one module (`stampTargetBytesFromCost`); the `utils/stamps.js` API surface is unchanged and its `generateStamp`/`generateStampedKey` remain the single-threaded reference miners (parity oracle for the engine path, and the stamped-key production path).
- **node**: The fast stamp engine supports the full RNS 1.6.0 generation surface: `nodeStamper.generateStamp` and `generateStampSync` accept the options-object form (`expandRounds`, `size`, `signal`) alongside the legacy positional `expandRounds`, mine against fractional 8.8 fixed-point costs on the TAB target grid (byte-identical targets at whole-number costs, so LXMF integer-bit callers are unaffected — fractional costs like `PR_VALUE` 15.8 previously threw a `RangeError`), and support arbitrary stamp sizes (14-byte `Identity.STAMPLENGTH` detached stamps for announces and path requests, not just 32-byte trials). The worker op receives the options object, so announce stamp mining at the rollout target 25.0 runs in the worker thread instead of blocking the host event loop for minutes. `signal` is honoured before dispatch and on the synchronous-fallback path; a search already dispatched to the worker cannot be interrupted (`AbortSignal` is not structured-clonable).
- **wasm-stamper**: `generateStamp` accepts the options-object form (`expandRounds`, `size`, `signal`) alongside the legacy positional rounds, mines against fractional 8.8 fixed-point costs on the RNS TAB target grid (`RNS/Stamps.py` `target_from_cost` — byte-identical targets at whole-number costs, so integer-bit callers are unaffected), supports arbitrary stamp sizes (14-byte `Identity.STAMPLENGTH` detached stamps), and honours an `AbortSignal` at its yield points, resolving to `null` when aborted. Cost 0 is now accepted (Python `target_from_cost(0)` = 2²⁵⁶, which every digest satisfies) instead of rejected; negative and over-cap costs still throw.
### Fixed
- **core**: Destination announce stamp mining no longer blocks the host event loop: `Destination.ensureStamp`, `Transport.stampPathRequest` and `generateDiscoveryStamp` now mine through the installed stamp engine (`generateStamp` in `utils/stamper.js`) instead of the single-core reference miner in `utils/stamps.js`, whose per-trial hashing ran synchronously on the calling thread. With `@reticulum/node`'s fast engine installed, announce stamp mining at the RNS 1.6.1 rollout target (`DESTINATION_VALUE` 25.0 ≈ 2²⁵ ≈ 33.5M trials per destination) runs entirely in the stamp worker thread — previously one continuous multi-minute event-loop block per destination (measured at 248 s with ~49.7M hash calls in a Signal K plugin CI run, freezing any Node host that emits stamped announces; a `setInterval` heartbeat now keeps firing throughout, regression-tested in `@reticulum/node`). Announce and path request generation pass the Python parameters explicitly — `expandRounds: 0` (Python `generate_stamp(..., expand_rounds=0)` for announces and path requests: the workblock is the raw material, not the 3000-round LXMF default) and the 14-byte `Identity.STAMPLENGTH` size — and the stored stamp value remains the fractional 8.8 one from `Stamps.stamp_value` parity.

## [0.10.0] - 2026-11-24
### Added
- **core**: Link MTU discovery parity (Python `LINK_MTU_DISCOVERY`, default on): `Link.initiate` now proposes the next-hop interface's hardware MTU in the LINKREQUEST signalling instead of always proposing the protocol MTU (500), so JS-initiated links upgrade above 500 over interfaces that can carry larger frames. `TransportCore.nextHopHwMtu(destinationHash)` reads the routing table's egress interface `hwMtu` (the JS counterpart of Python's `Transport.next_hop_interface_hw_mtu`), gated by the new `TransportCore.LINK_MTU_DISCOVERY` static (set it to `false` for the old behavior). The responder adoption / LRPROOF echo / initiator confirmation legs were already wire-compatible; a Python-initiated link to a JS responder already upgraded, while a JS initiator never did.
- **core**: `Interface.optimiseMtu` threshold comparisons aligned to the Python reference table: every tier now uses `>=` (previously only the 1 Gbit tier did, so exactly 100 Mbit/s mapped to 16384 instead of 32768, and exactly 62500 to `null` instead of 1024).
- **core**: RNS 1.6.1 discovery dual-stamp verification: `parseDiscoveryAnnounce` transitionally accepts stamps mined against either the non-expanded workblock (checked first, Python `InterfaceAnnounceHandler`'s fast path) or the expanded one (fallback), reporting the value from whichever validated — cross-verified against the vendored Python 1.6.1 reference in both directions (Python-minted non-expanded and expanded stamps both parse, with bit-for-bit matching fractional values via `test/fixtures/discovery-stamps-rns161.json`; a JS-mined non-expanded stamp is accepted by Python's handler at the identical value).
- **core**: Discovery stamp verification now uses the RNS fractional (8.8 fixed-point TAB) cost grid from `utils/stamps.js` instead of the LXMF whole-bit primitives — Python's discovery handler validates with `Stamps.stamp_valid`/`stamp_value`, so required values and reported values support the full fractional domain (e.g. 15.8), and reported values match Python's (e.g. 16.2578125) instead of truncating to whole bits. The regenerated `discovery_tcp.json` fixture carries the 1.6.1 handler's fractional value and config entry.
- **core**: `generateStamp` accepts a `size` option (Python `generate_stamp(..., size=...)`); interface-discovery stamps pass 32 (the Python default) while destination/path request stamps keep the 14-byte default.
- **node**: TCP and Local shared-instance interfaces opt into hardware-MTU autoconfiguration (`autoconfigureMtu` + `optimiseMtu()` from their nominal bitrate), matching the Python reference's `AUTOCONFIGURE_MTU = True` on the TCP and Local interfaces. The resulting `hwMtu` feeds link MTU discovery (see the `@reticulum/core` entries): a JS initiator now proposes the interface MTU — 16384 at the TCP default 10 Mbit/s, 524288 at the Local loopback 1 Gbit/s — instead of always proposing the protocol MTU (500).
### Changed
- **core**: Type declarations are now platform-agnostic: `@reticulum/core` no longer requires `@types/node` to build or to consume. The global `"types": ["node"]` moved out of `tsconfig.base.json` into the Node-only packages (`@reticulum/node`, `@reticulum/websocket-server-node`), while core, lxmf, rfed, rngit and webrtc-node now type-check with `"types": []`. Emitted declarations reference the standard web-platform stream globals (`ReadableStream`, `WritableStream`, `WritableStreamDefaultWriter`, `ReadableStreamDefaultController`) instead of `node:stream/web`, and `Interface.socket` is now a structural `InterfaceSocket` shape (`writable`/`write`/`close`/`destroy`, all optional) instead of `import('node:net').Socket` — Node sockets and browser WebSockets both remain assignable. Timer detachment (`unref`) and `process`/`Deno.env` reads keep their runtime behavior on every platform; only the type-level Node coupling is gone.
- **core**: RNS 1.6.1 emission defaults: `Transport.STAMP_DESTINATIONS` and `Transport.STAMP_PATH_REQUESTS` now default to on, matching upstream's "Enabled stamp generation" (announces and path requests we emit carry stamps; announce stamps are one-shot per destination, mined at `DESTINATION_VALUE` 25.0 on first announce and reused; path request stamps at `PR_VALUE` per tag). Upstream mines in background worker processes and persists stamps under `storage/stamps/`; we mine inline within the awaited `announce()`/`requestPath()` and re-mine after restart — slower first emission, identical wire behavior. Consumers on slow runtimes can lower `stamps.destinationValue`/`prValue` or opt out via `stamps.stampDestinations`/`stampPathRequests`.
- **core**: `Destination.stampTargetValue`/`setStampValue` now floor at `Transport.DESTINATION_VALUE` (Python `Destination.target_value`/`set_value` clamp to `max(value, Transport.DESTINATION_VALUE)`), not `DESTINATION_COST`.
### Fixed
- **core**: RNS 1.6.0 network-stamp primitives (`src/utils/stamps.js`), mirroring `RNS/Stamps.py`: fractional fixed-point cost helpers (8.8 encoding with the authoritative 256-entry mantissa table, digest-checked against the Python reference), fractional `stampValue`/`stampValid`, 14-byte detached `generateStamp` (announces, path requests) and `generateStampedKey` (X25519 keystamps for link requests and identities). All hashing routes through the pluggable engine seam, so the `@reticulum/node` fast engine accelerates these automatically. Verified against the vendored Python 1.6.0 reference with fixture vectors (`test/fixtures/rns160-stamps.json`).
- **core**: RNS 1.6.0 announce stamp parsing (receive side): `Identity.validateAnnounce` now parses the 18-byte stamp extension payload (marker `0xC1`, stamp, fixed-point link cost) appended to `app_data` by 1.6.x peers — validating the stamp, exposing `stamp`/`stampValue`/`linkCost`/`stampValidated` on the result, stripping the extension from the application-visible `app_data`, and honouring `checkStamps`/`requiredStampValue`/`enforceStamps` options. The transport passes interface-level requirements and persists stamp metadata in the known-destinations cache; `Transport.recallStampValue`/`recallLinkCost` expose it. Verified both ways against Python 1.6.0 (Python-emitted announce validated in JS; JS-emitted announce validated by Python).
- **core**: RNS 1.6.0 announce stamp emission (send side): `Destination.ensureStamp`/`_extPayloadForAnnounce` generate the 14-byte destination stamp (one-shot, mined once and reused across announces) and append the extension payload to `app_data` before signing, plus `Destination.setLinkCost`/`setStampValue`/`getLinkCost`/`stampMaterial` mirroring the Python `Destination` API. Emission is gated behind `Transport.STAMP_DESTINATIONS` (default off, matching upstream 1.6.0).
- **core**: RNS 1.6.0 path request format and stamps: outbound `path?` requests now always carry the requesting transport id (`dest_hash ‖ transport_id ‖ tag`, 48 bytes, Python 1.6.0 form) and can append a 16-byte stamp extension at `PR_VALUE` when `STAMP_PATH_REQUESTS` is on; inbound parsing accepts the stamped 64-byte, 48-byte and legacy 32-byte forms, flags any other size as a protocol violation, and validates stamps against the receiving interface's `pr_cost` (new `Interface.prCost`, default `PR_COST` 15.8) with a `HASHMAP_IS_EMPTY`-style transition diagnostics path — enforcement off by default. Cross-verified with the Python reference both ways (Python-stamped request answered; JS-stamped request validated by Python).
- **core**: RNS 1.6.0 link request stamps: the initiator mines its ephemeral X25519 key against `dest_hash ‖ ephemeral_sig_pub` at the destination's announced link cost (15 s watchdog, `Link.STAMP_FAILURE` on timeout), and the responder always records the achieved value on the link (`Link.stampStatus`/`stampCost`) and rejects below-cost requests when `LR_STAMPS_ENFORCED` is on. Zero extra wire bytes. Cross-verified with Python (Python computes the identical fractional value for a JS-mined keystamp).
- **core**: RNS 1.6.0 identity stamps: `Identity.generate({ value })` mines the X25519 key against the freshly generated Ed25519 signing key (Python `Identity.create_keys(value=…)`) and `Identity.getStampValue()` exposes the achieved fractional value. Cross-verified with Python (identical value both ways).
- **core**: RNS 1.6.0 resource advertisement parity: `app_flag` (flags bit 6) is emitted/decoded (`Resource.appFlag`, `ResourceFlag.APP_FLAG`, `ResourceAdvertisement.appFlag`), and resource advertisements exceeding the link's negotiated MDU drop their initial hashmap (Python `ResourceAdvertisement.pack`), which the receiver answers with a `HASHMAP_IS_EMPTY` (0xFE) RESOURCE_REQ; senders answer it with hashmap segment 0, and the existing EXHAUSTED (0xFF) flow is unchanged. Also gated receiver re-requests behind `waitingForHmu` (Python `Resource.waiting_for_hmu`).
- **core**: `[stamps]` configuration parity: `Reticulum({ stamps: { … } })` maps the Python `[stamps]` config section onto the transport knobs (`enableStamping`, `enforceStamps`, `stampDestinations`, `stampPathRequests`, `alwaysStampLinkRequests`, `destinationCost`, `destinationValue`, `prCost`, `prValue`, `lrCost`).
- **core**: Transport stamp-phase knobs mirroring the Python `Transport` class: `STAMPS_ENABLED`/`STAMPS_ENFORCED`/`LR_STAMPS_ENFORCED`/`STAMP_DESTINATIONS`/`STAMP_PATH_REQUESTS`/`STAMP_LINK_REQUESTS`/`ALWAYS_STAMP_LINK_REQUESTS`, default costs/values (`DESTINATION_COST` 23.5, `DESTINATION_VALUE` 25.0, `PR_COST`/`PR_VALUE` 15.8, `LR_COST` 12.5) and `LINK_COST_CAP` 40 — enforcement stays off, matching the upstream 1.6.0 rollout phase.
- **core**: Ingress-control and held-announce timing gates (`Interface.nowSec`) no longer use `performance.timeOrigin + performance.now()`: that composite clock proved non-monotonic on Android/Termux — it jumps backwards by whole seconds under async load (e.g. proof-of-work mining churn) — corrupting announce/PR frequency windows, burst latches and held-announce release gates. It is now plain wall clock (`Date.now()/1000`), matching the Python reference's `time.time()` semantics for the same gates.
- **core**: `stampWorkblock` with zero expansion rounds now returns the material itself in both the WebCrypto default engine and the Node fast engine (Python-faithful `not expand_rounds` semantics), instead of an empty block — RNS 1.6.0 network stamps always hash the raw material.
- **node**: The real-Python backbone interop test now works against the Python reference 1.6.1: upstream moved the backbone connect out of the client constructor into the framework's `final_init()` hook (so a directly-constructed interface no longer dials in `__init__`, and CI's unpinned `pip install rns` picking up 1.6.1 broke the test), and the 1.6.1 client emits a tunnel-synthesis packet right after connecting, which is no longer mistaken for the test's ping payload. The test now invokes `final_init()` only when the constructor did not connect (older references self-connect) and filters for the actual ping. Verified against both pip 1.5.7 and the vendored 1.6.1 — the JS backbone listener interoperates with 1.6.1 clients including the new early tunnel synthesis.
### Security
- **core**: `Identity.validateAnnounce` no longer lets an unstamped announce bypass stamp enforcement: the `STAMPS_ENFORCED` gate previously ran only when the app_data was at least `EXTPAYLOADLENGTH` (18) bytes long, so an attacker could skip the announce proof-of-work entirely by sending a stamp-less announce with short or absent app_data — exactly the spam the stamps exist to stop. The gate now applies to every announce when enforcement is on, matching the Python reference (`validate_announce` checks enforcement outside the app_data branch).
- **core**: `Link.accept` (and therefore `Destination.acceptLink`/`respondToLinkRequest`, which now return `null` for a rejected request) validates the LINKREQUEST payload length like the Python reference's `validate_request` — exactly 64 bytes (ephemeral keys) or 67 bytes (keys + MTU signalling) — and converts every handshake failure (e.g. an all-zero X25519 ephemeral key failing key derivation) into `null` instead of throwing a raw WebCrypto error into the `link_request` listener. The RNS 1.6.0 link-request stamp enforcement error still throws distinctly. In-tree callers (`LXMRouter`, `RFedNode`, WebRTC signaling) null-check the result.
- **core**: `Link._handleLRRTT` treats a non-finite or negative reported RTT as a protocol error and tears the link down. A msgpack float64 can carry NaN/Infinity, and `Math.max` propagates NaN into `keepaliveInterval`/`staleTime` — silently disabling the staleness watchdog (NaN comparisons are always false) and arming request timeouts with an immediate fire. The Python reference is immune by accident (`max(measured, nan)` returns `measured`) and tears down on RTT processing errors.
- **core**: `Resource.hashmapUpdate` bounds the receiver's hashmap at the advertised part count: a RESOURCE_HMU whose map_hashes would grow the hashmap past `totalParts` now cancels the transfer. Previously a malicious authenticated peer could grow the array without bound by streaming HMU packets — each one refreshes the transfer watchdog, so nothing ever reclaimed the memory. `Resource.accept` likewise rejects an advertisement whose carried hashmap fragment exceeds the advertised part count. The Python reference pre-allocates the hashmap to exactly `total_parts` and writes by index, so growth is impossible there.
- **core**: `Link.failedSplitResources` (the remembered failed split-resource transfers) is capped at `Link.MAX_FAILED_SPLIT_RESOURCES` (4096, FIFO) — entries were previously added on every failed split transfer and never pruned, growing for the lifetime of the link.
- **node**: `TCPServerInterface` now drops spawned client interfaces from its set when their connection goes away (a terminal `closed` event on the adopted socket). Previously every accepted-then-disconnected connection leaked one dead interface object — with its socket reference, streams and IFAC state — into `spawnedInterfaces` for the lifetime of the server, unbounded over a server's uptime. The backbone and WebSocket servers already pruned on close; the plain TCP server now matches.
- **node**: `UDPInterface._onMessage` wraps the inbound-stream enqueue in a try/catch: a datagram racing `disconnect()`'s controller close across the IFAC-unseal await previously escaped as an unhandled rejection (the socket `message` handler has no caller-side catch), crashing the process under Node's default `--unhandled-rejections=throw`.
- **rngit**: `parsePack`/`inflateWithBounds` now bound pack-entry decompression: the hand-rolled DEFLATE decoder aborts as soon as its output exceeds the entry's declared size (passed as the new `maxLen` argument), and the declared size itself is capped at an absolute `MAX_ENTRY_SIZE` (512 MiB). Previously a malicious rngit node could hand a client a small pack whose entries inflate to gigabytes — the size check only ran after full decompression — an OOM via a single fetched bundle.
- **rngit**: `applyDelta` caps the eager `new Uint8Array(targetSize)` allocation at `MAX_DELTA_TARGET_SIZE` (256 MiB, matching the Resource reassembly cap): a crafted delta header varint can otherwise name up to ~4 GiB, which the old code allocated before any validation.

## [0.9.13] - 2026-10-18
### Changed
- **node**: The `rfed` CLI now defaults `--storage-limit-mb` to 500, matching Python lxmd's default `message_storage_limit` (500 MB). The LXMF message store and rfed blob store live in RAM; without a cap they grow with mesh traffic until the process is OOM-killed. Operators can raise, lower, or — with the argument — override it; an explicit value always wins.
### Fixed
- **core**: `Resource` transfers are now bounded by a watchdog (Python `Resource.__watchdog_job` parity — the JS port had none). A stalled transfer on a link whose peer keeps answering keepalives — alive at the link layer, wedged at the application layer — previously never completed, never timed out, and never released its buffers: the accumulated received parts on the receiver, the payload plus encrypted part slices on the sender. Such links never go stale, so nothing else would ever free the memory, and every retried sync cycle pinned another stalled transfer — compounding into multi-GB heap growth during sync-failure storms (observed live: 46 outgoing + 10 incoming in-flight resources on a node ~1.5 h before OOM). The sender retries a request-less advertisement a bounded number of times, then cancels; it cancels a part-transfer whose activity dries up for the whole retry window. The receiver re-requests outstanding parts with a shrinking window, and cancels once retries are exhausted. A cancelled/failed transfer now also unregisters from its link's transfer maps and drops its buffers (previously cancelled/rejected transfers stayed registered until the link closed).
- **core**: A failed or timed-out `Link.request()` now cancels its stalled oversized RESPONSE transfer outright (the request id travels in the advertisement's `q` field), instead of leaving a half-received response registered on the cached link — every retry cycle had accumulated another one.
- **core**: The receiver request window now adapts like the Python reference instead of sitting frozen at 4 parts per round-trip: it grows while the transfer drains healthily (ceiling 10 on slow links, 75 on fast ones — probed from the achieved window rate), and shrinks on watchdog stalls. A frozen window of 4 made large transfers crawl (a 10 MB peer-sync container took thousands of round-trips), keeping transfer concurrency — and with it the retained in-flight buffers — artificially maximal. This matters especially now that fast worker-based stamping no longer throttles the pipeline.
- **core**: The sender drops its redundant payload reference once a transfer is prepared (part slices are the wire form and all the sender ever needs again), and split transfers drop the caller's `data` once the full plaintext is captured for segmenting — halving the per-transfer retained footprint in both cases.
- **core**: Incoming transfers on a link now remember the request window the last transfer adapted to (Python `Link.last_resource_window`): new incoming transfers resume at the earned window instead of re-learning throughput from 4 parts per round-trip on every transfer, so repeated peer syncs / client fetches over one link keep the earned drain rate.
- **core**: REQUEST handlers now receive the arrival link as a sixth argument (Python's `link_id`), so destination-scoped services can correlate it — used by the LXMF propagation node's inbound-sync admission control.
- **lxmf**: `LXMPeer.sync()` can no longer be re-entered mid-sync (Python `LXMPeer.sync` IDLE-gate parity): an overlapping driver pass — the sync interval firing while a stalled transfer is still pending — previously started a second link and a second full container against the same peer, piling up in-flight syncs. The gate covers the whole sync, and link establishment moved inside the guarded region so any failure resets the state machine instead of wedging the peer out of all future syncs.
- **lxmf**: `LXMPeer.sync()` now bounds its outbound transfer wait at `RESOURCE_TRANSFER_TIMEOUT_MS` (default 60 s, overridable per peer via `transferTimeoutMs`). The JS Resource has no sender-side watchdog, so a stalled receiver on a keepalive-sustained link — pings answered, parts never pulled — previously hung the sync forever holding the container buffers and the link; the timeout unwinds it through the existing failure teardown.
- **lxmf**: `LXMRouter.syncPeers()` skips overlapping passes: a pass that outlives its driver's interval no longer lets the next interval start a concurrent second pass over the same peers.
- **lxmf**: `LXMRouter.processedTransientIds` (the sync-dedup map) is now TTL-pruned after 180 days (Python `MESSAGE_EXPIRY * 6` parity) via the new `LXMRouter.tickMaintenance()`, and the insert path prunes lazily at most every 5 minutes, so the map no longer grows without bound on long-running nodes even when no driver calls maintenance.
- **lxmf**: Messages parked while their sender's identity is unknown are now parked in per-link buckets instead of one slot per link: several messages from the same not-yet-identified sender (or from distinct unknown senders, opportunistically) previously clobbered each other — only the last survived and was delivered on identify. Parked buckets are dropped when their link closes (LINKIDENTIFY can never arrive on a dead link; previously the parked wire buffers were pinned for the router's lifetime, one per dead link), and the total parked count is capped at the new exported `MAX_PARKED_MESSAGES` (128), dropping oldest first, so unknown-sender floods cannot pin memory.
- **lxmf**: `PropagationNode.locallyProcessed` / `locallyDelivered` (the ingest-dedup caches) are now timestamped and TTL-pruned after 180 days (the same Python `MESSAGE_EXPIRY * 6` parity) via `tickMaintenance()` — which now also returns a `dedupPruned` count — and lazily on the ingest path, so the caches no longer grow without bound on long-running nodes.
- **lxmf**: Propagation-node admission control, mirroring the Python reference's `offer_request` levers: `/offer` replies `ERROR_THROTTLED` (0xf6) when `maxInboundSyncs` (default 3, Python `MAX_INBOUND_SYNCS`) peer-sync transfers are already in flight, when another stamp batch is validating (`sequentialValidation`, lxmd default on), or when the peer is in the `throttledPeers` window (`stampThrottleSecs`, default 180, Python `PN_STAMP_THROTTLE` — applied when an inbound batch contains invalid stamps, which also tears its transfer down). `staticPeerHashes` bypass the gates, as Python's static peers do. This is the node-side counterpart to the transfer watchdog and window scaling: it bounds how much ingest work and buffer a busy node carries at once.
- **lxmf**: The `/offer` want-list never re-wants a processed transient id: stored, locally delivered, and ingest-filter-dropped ids are all recorded in `locallyProcessed`, so a dropped mirror is not re-pulled on the next sync round — and not re-pulled in bulk when a peer re-peers after rotation or restart and offers its backlog afresh. (Previously only stored ids were excluded; locally delivered messages were re-pulled once per re-offer.)
- **lxmf**: New `ingestFilter` option on the propagation node: an application hook deciding which **mirrored** blobs — offer-born peer-sync transfers — to store. The hook never sees direct submissions to the node: for those the node is the origin custodian and the only copy, so dropping one would silently destroy the sender's message (a black hole); the protocol's per-peer handled state is distribution bookkeeping, not garbage collection, so dropping a mirror only declines to mirror it. `ingestBlobs()` gained an `origin` parameter (`"peer-sync"` / `"submission"`) and reports a `dropped` count. This is the metered-connectivity lever: a boat's node can keep third-party submits (custody) while declining to mirror the mesh's third-party backlog (bytes).
- **lxmf**: `LXMPeer.sync()` now honors the Python reference's client-side levers: a failing sync attempt arms a cumulative backoff (`SYNC_BACKOFF_STEP_SECS`, 12 min — the next attempt is postponed; a link that reaches ready resets it), and an `ERROR_THROTTLED` offer response postpones the next sync by `PN_STAMP_THROTTLE_SECS` (180 s) without marking the offered messages handled. Before this, a failing or throttled peer was re-synced on every pass, hammering the peer and re-pinning transfer buffers.
- **lxmf**: Peer-table promiscuity caps (Python lxmd parity) — an uncapped autopeering node peers with every discovered node and keeps them forever, so N peers × per-sync transfer footprints pile up even with no memory leak: the peer table is capped at `MAX_PEERS` (20, overridable via `enableAutopeer(maxPeeringCost, { maxPeers })`), `rotatePeers()` (run from `syncPeers()`) drops the least-useful peers — unreachable first, then lowest acceptance rate below `ROTATION_AR_MAX` — to restore `ROTATION_HEADROOM_PCT` (10%) headroom, static peers (`staticPeers` option) are exempt, peers not heard from for 14 days (`PEER_MAX_UNREACHABLE_SECS`, Python `LXMPeer.MAX_UNREACHABLE`) are unpeered by `syncPeers()`, and autopeering only considers announces within `AUTOPEER_MAXDEPTH` (4) hops.
- **lxmf**: Admission-control peers are now keyed by the peer's derived `lxmf.propagation` destination hash (Python's `remote_hash`) instead of the identity hash — this is the form operators configure `staticPeerHashes` in, so the bypass actually matches real static-peer configuration.
- **rfed**: `RFedClient` now tears down the single-shot link behind every call (subscribe, unsubscribe, oversized publish, pull, notify register/unregister/clear) when the call settles, success or failure. Previously each call abandoned its link: an idle link never expires on its own — the initiator watchdog pings, the responder pongs, and the pong refreshes `lastInboundTime` — so the zombie link (ephemeral key material, per-link maps, a 1 Hz watchdog timer) lived forever on both the client and the node, accumulating one link pair per call into heap exhaustion on busy clients and nodes. This is the remaining member of the LXMF-propagation/RFed OOM family addressed in 0.9.10–0.9.12 (verified by driving 60 subscribe calls on a loopback mesh: link tables previously grew to 60 on both ends and never drained; now they return to 0 per call and heap stays flat). The node side of the same contract was already correct — `RFedNode` peer-sync and backup-push links tear down in `finally`.
- **rfed**: `RFedNode.syncPeers()` and `tickBackupDelivery()` skip overlapping passes: a tick that outlives its driver's interval no longer lets the next interval start a concurrent second pass (syncing the same peer over two links at once, or draining the backup-push queue twice). Skipped passes report `0` / all-zero counts.
- **rfed**: Publish-path admission control, mirroring the LXMF propagation node's levers: oversized publishes arriving while `maxInboundPublishes` (default 3) transfers are already in flight are refused with RESOURCE_RCL at advertisement time; untrusted publishers are capped at `maxPublishBytes` (1 MiB) per publish; an identified publisher whose publish fails stamp validation is throttled for `stampThrottleSecs` (180 s, the LXMF `PN_STAMP_THROTTLE` lever); `trustedPublishers` (identity hashes) bypass the gates. Single-packet publishes are unaffected. This bounds what publishers can pin in transfer buffers on a busy node.
- **websocket-server-node**: The WebSocket server now drops a spawned client interface from its tracking set when the connection goes away. Previously every accepted connection was added but never removed — a server-side adoption never reconnects, so each disconnected client (websocket, streams, IFAC state) was pinned for the lifetime of the server, accumulating one dead interface per disconnected client on browser-facing nodes where clients reconnect aggressively.

## [0.9.12] - 2026-10-17

## [0.9.11] - 2026-10-17
### Fixed
- **core**: `Link.request()` no longer leaves a pending REQUEST entry whose response promise nobody holds when the link tears down (or the response timeout fires) while the transmit is still in flight. The entry is registered before transmit (so a same-tick loopback response finds it), but during the `advertise()`/`sendPacket()` await nobody yet holds the promise — a teardown in that window rejected it unheld, surfacing as an unhandled rejection that crashes the process (observed as a `signalk-server` crash: `Link closed before RESPONSE arrived` from `Link._rejectPendingRequests` during a stale-link teardown). Pending entries now track whether the promise has been handed out: unheld entries settle quietly (and `request()` rethrows the recorded reason once the transmit settles, also no longer hanging forever behind a wedged transmit), held entries reject to their holder as before.
- **core**: `Link.teardown()` is now best-effort: a failed LINKCLOSE send is logged and the link still closes locally. The close packet is advisory (the peer also learns from its own watchdog), and `teardown()` rejecting on a dead path turned every fire-and-forget teardown call (LXMF peer teardown, channel timeout) into a potential unhandled rejection while dead links were being cleaned up.
- **core**: The transport's interface "packet" listener now catches and logs rejections from `_routeIncomingPacket`. The listener promise is discarded by `dispatchEvent`, so any failure anywhere in the ingress pipeline (announce ingest, dedup, proofs, path requests, destination/link receive — including app handlers reached through them) previously surfaced as an unhandled rejection that crashed the process.
- **core**: The transport's 5 s maintenance sweep no longer lets failures escape: `_sweepTick` guards each interface's held-announce processing, and the interval callback catches rejections from the async sweep.
- **core**: The WebSocket interface's KISS inbound path no longer throws when a frame arrives after the inbound stream was errored/closed (e.g. reconnect races): the `controller.enqueue` call is guarded and the frame dropped with a debug log instead of escaping the async message listener as an unhandled rejection.
- **lxmf**: `LXMPeer.sync()` now tears its link down when anything after link establishment fails (identify error, failed `/offer` request, transfer failure). Previously every failed sync leaked a zombie ACTIVE link whose watchdog later stale-tore it down — the trigger that turned a `@reticulum/core` pending-REQUEST orphan into an unhandled-rejection process crash during propagation peer syncs.
- **node**: The HTTP POST server's idle-peer reaper now catches rejections from a peer's `disconnect()`. The reaper runs on an interval whose callback discards promises, so a failing disconnect (e.g. the inbound loop's promise rejecting) previously escaped as an unhandled rejection that crashed the process.

## [0.9.10] - 2026-10-17
### Fixed
- **core**: **core**: `Link.request()` no longer leaks an orphaned REQUEST timeout timer when the transmit fails. The pending-request entry is registered before transmit (so a same-tick loopback response finds it), but if `transport.sendPacket()` or the request `Resource` advertisement threw, `request()` rethrew without ever returning the response promise — the entry's timeout timer then rejected a promise nobody held, surfacing as an unhandled rejection that crashes the process under Node's default `--unhandled-rejections=throw` (observed as periodic `signalk-server` crashes: `REQUEST to /offer timed out after 15288ms` from LXMF propagation peer syncs). A failed transmit now discards the pending entry and disarms the timer before rethrowing.
- **core**: **core**: `WebRTCSignaling.connect()` no longer leaks an orphaned SDP-answer waiter when sending the offer fails. The answer waiter is armed before the offer goes out (same-tick loopback race-safety, `_receiveSDP`), but a failed `_sendSDP` rethrew without ever awaiting the waiter — its 20s timeout then rejected a promise nobody held, crashing the process with an unhandled rejection. `_receiveSDP` now returns the waiter split into `promise` + an idempotent `cancel()` (settles the promise and releases the timer/listener), and `connect()` cancels the waiter before rethrowing a send failure.
- **core**: **core**: `Link.send()` no longer leaks a pending link-proof entry (`_pendingLinkProofs`) when the transmit fails — the packet never left, so its PROOF can never arrive — and a link's pending proof entries are now cleared when the link transitions to CLOSED.
- **lxmf**: **lxmf**: the link backchannel `data` listener attached by `LXMRouter._attachLinkMessageListeners` now catches processing failures instead of leaking them as unhandled rejections (which crash the process under Node's default `--unhandled-rejections=throw`). `dispatchEvent` discards listener promises, so a throwing `_processIncomingMessage` (malformed payload, storage failure) previously killed the process; the delivery-destination listener already had this guard.

## [0.9.9] - 2026-10-16
### Added
- **core**: Pluggable proof-of-work stamp engines (work doc #45): `@reticulum/core/src/utils/stamper.js` now delegates its five stamp primitives (`fullHash`, `stampWorkblock`, `stampValid`, `stampValue`, `generateStamp`) to a swappable engine. The default engine remains the pure-WebCrypto implementation (WinterTC-only, browser-safe, byte-identical wire behavior), and importing the package never changes it — consumers opt in explicitly via `setStamper(engine)` / reset via `setStamper(null)`, with `getStamper()` for introspection. The engine interface is entirely Promise-based, so any runtime can plug in an engine of its own (e.g. one offloading stamping to a Web Worker in the browser). The per-round msgpack counter helper is now exported as `msgpackUint` so alternative engines can build byte-identical workblocks.
- **lxmf**: `LXMRouter` accepts an optional third `options` argument with `options.stampEngine`: a pluggable proof-of-work stamp engine (work doc #45) installed process-wide via core's `setStamper`, replacing the WebCrypto default for every stamp operation (message stamp generation, propagation blob validation, peering). Omitting it keeps the browser-safe default; `@reticulum/node` ships a fast ready-made engine (`nodeStamper`) for Node.js consumers.
- **rfed**: `RFedNode` accepts a `config.stampEngine` option: a pluggable proof-of-work stamp engine (work doc #45) installed process-wide via core's `setStamper`, replacing the WebCrypto default for every stamp operation (rfed channel stamps, LXMF message stamps, propagation blob validation). Omitting it keeps the browser-safe default; `@reticulum/node` ships a fast ready-made engine (`nodeStamper`) for Node.js consumers.
- **node**: Fast `node:crypto` stamp engine (work doc #45): `nodeStamper` replaces `@reticulum/core`'s WebCrypto default with an engine that builds workblocks via `hkdfSync` + `createHash` (~18× faster), validates stamps via `hash.copy()` + `update(stamp)` with bytewise comparison against the `2^(256-cost)` threshold (~30× faster per trial, no BigInt/hex round-trips), caches workblocks in an LRU keyed by material + expansion rounds, and runs workblock builds and stamp generation in a `node:worker_threads` worker (mirroring the Python reference's worker-process design) with transparent synchronous fallback when workers are unavailable. Install explicitly with `useNodeStamper()` (importing the package has no side effects); `stopNodeStamper()` releases the worker and cache.
- **node**: `LXMRouter` (via `@reticulum/lxmf`) and `RFedNode` (via `@reticulum/rfed`) accept a `stampEngine` option, so running an LXMF/rfed propagation node can install the fast engine at construction — covering both stamp generation for outbound LXMF and stamp validation on the propagation path.
- **node**: The `rfed` CLI runner now passes the fast stamp engine to the rfed node and the optional LXMF propagation node it boots.
### Changed
- **core**: `Destination`'s `link_request` event detail key `transport` (which actually held the receiving interface) is renamed to `receivingInterface`; `Destination.acceptLink` / `respondToLinkRequest` and `Link.accept` take an optional `receivingInterface` parameter that callers should pass through from the event.
### Fixed
- **core**: **core**: routed sends no longer fail with the opaque "Interface … has no packet writer" error when a known path has no usable egress interface — a route hydrated from storage whose interface never re-associated (e.g. leaf stacks whose default interface is the writer-less AutoInterface parent, which does no transmitting of its own), or an interface mid-reconnect between writer generations. Such a path is now expired before the send, degrading to the leaf fallback exactly like the unresponsive-path case: the packet goes out on the default interface when it can, the caller gets the actionable `No route to host` error otherwise, and a fresh `path?` request or announce rebuilds the route.
- **core**: Link return-path capture on the responder side (work doc #43): `Link.accept` now records the interface a LINKREQUEST arrived on as the link's `attachedInterface` (reference `Link.attached_interface`), and the initiator pins the same from the LRPROOF's arrival interface. `TransportCore.sendPacket` routes LINK-destination packets (LRPROOF, link DATA, keepalives, teardown) over that interface when no routing-table entry exists for the link id, instead of falling back to the default interface. A node serving several clients over its own listening interfaces now reaches every client, and one client's disconnect no longer breaks the other clients' established links.
- **lxmf**: Inbound link handlers pass the `link_request` event's `receivingInterface` to `acceptLink`, pinning each accepted link's return path to its arrival interface (work doc #43).
- **rfed**: Inbound link handlers pass the `link_request` event's `receivingInterface` to `acceptLink`, pinning each accepted link's return path to its arrival interface (work doc #43).

## [0.9.8] - 2026-10-10
### Added
- **core**: `Identity.fromBytes` now accepts both the canonical 64-byte format and the legacy 128-byte reticulum-js private+public export, so existing key files keep loading without conversion. New identity-key interop tests verify round-trips against the Python reference (`RNS.Identity.from_file` / `to_file`) in both directions; they are skipped when Python is unavailable.
### Changed
- **core**: Identity private-key storage now uses the Python reference's canonical 64-byte format (`X25519_priv || Ed25519_priv`, matching `RNS.Identity.get_private_key()` / `from_bytes`): `Identity.getPrivateKey()` returns 64 bytes and `loadOrGenerate` writes 64-byte key files, making them directly loadable by Python Reticulum tooling (work doc #9). The public halves are derived from the private scalars on load via the RFC 8037 JWK `x` field, still purely within Web Crypto.

## [0.9.7] - 2026-10-05
### Fixed
- **lxmf**: Router-initiated links now carry the compression provider (`link.bz2`), so compressed inbound Resources on them can be assembled (Reticulum PROTOCOL-SPEC.md §10.2). The Python reference compresses Resource transfers by default (`RNS.Resource(auto_compress=True)`), so without this a sync from a Python propagation node failed with "Resource is compressed but no bz2 module was provided". Covered: the outbound propagation link used by `submitToPropagationNode` / `syncFromPropagationNode` (the /get responses and acks), DIRECT delivery links (a peer may send large LXMF messages back over the link we initiated), and `LXMPeer` peer-sync links (Python `LXMPeer` responses default to auto-compress). Links stay uncompressed when no provider is configured. Outgoing `LXMPeer` transfer Resources now pass the provider as well, matching the Python reference's default auto-compress — a transfer is only flagged compressed when compression actually shrinks the data, so peers without a provider are unaffected.
- **rfed**: `RFedClient` now injects the compression provider (`link.bz2`) on every link it initiates — subscribe, unsubscribe, pull, notify register/unregister/clear, and oversized publish — so compressed node responses can be assembled (Reticulum PROTOCOL-SPEC.md §10.2). Previously only the publish Resource carried it, so a node that auto-compresses its responses (the Python reference does by default) failed the client with "Resource is compressed but no bz2 module was provided". Links stay uncompressed when no provider is configured.
- **rfed**: `RFedNode` peer-sync and backup links now carry the compression provider too — on links the node initiates (`syncWithPeer`, backup push) and on every inbound link it accepts (`rfed.node`, notify, and request destinations) — so a peer that auto-compresses (Python-style) can be understood, and the node's own oversized response Resources can compress. JS↔JS traffic is unaffected (responses default to uncompressed); this is interop hardening for auto-compressing peers.

## [0.9.6] - 2026-10-04
### Added
- **core**: `Destination.recalled(name, destinationHash, interfaceLayer, timeoutMs)` (work doc #34): creates a dialable OUT SINGLE destination from a destination hash the application learned through its own channels (e.g. an `rns://` URL). Because the LRPROOF cannot be verified without the peer's long-term public key (it is not carried on the wire), the identity is hydrated from the transport's known-destinations cache; when unknown, a path request is sent and the peer's announce awaited (`UnknownIdentityError` if unreachable within `timeoutMs`, default 30 s). The factory also fails fast with a `TypeError` for a malformed hash and with an error when the recalled identity does not hash to `destinationHash` under the given `name` (wrong app name for that hash).

## [0.9.5] - 2026-10-04
### Added
- **core**: `Destination` now dispatches an `announced` `CustomEvent` (work doc #34 narration) each time one of its announces actually goes on air, with `detail.destinationHash` and the announce packet's `detail.contextByte` (`NONE` for regular/periodic announces, `PATH_RESPONSE` for `path?` answers). Covers manual `announce()` calls, `announcePathResponse()` and periodic re-announce ticks; announces dropped before broadcast (failed transmission, stale in-flight straggler) do not emit it.
### Changed
- **core**: `Link` now imports `Identity` and `Resource`/`SplitResourceAssembler` statically instead of via dynamic `import()` calls in its hot paths (handshake, request/response, resource advertisement, and split-resource tracking), removing the per-operation module-resolution overhead and the implicit asynchrony it caused.
- **core**: Upstream compatibility sync with the Python reference RNS 1.5.1–1.5.6 (work doc #41): `Packet.deserialize` now rejects zero-length data fields; an ANNOUNCE exceeding the 500-byte MTU counts a protocol violation on the receiving interface; RNode RSSI/SNR readings persist across incoming frames instead of being cleared per frame; discovery announces only accept `ifac_netname`/`ifac_netkey` as non-empty strings, with the literal "None" stripped in housekeeping and config-entry generation; and a bz2 compressor failure falls back to uncompressed resource transfer.
- **node**: Upstream compatibility sync with the Python reference RNS 1.5.1–1.5.6 (work doc #41): spawned client/peer interfaces (backbone, auto, HTTP exchange) now inherit the parent's `gravity` alongside bitrate and ingress settings, matching the reference's spawn-site property propagation — a configured gravity now applies to path tie-breaks learned via spawned interfaces.

## [0.9.4] - 2026-10-03
### Changed
- **rfed**: `/rfed/get` (MESSAGE_GET) responses are never uncapped any more (rfed upstream
  07fdab1): the per-response cap (`config.transferLimitBytes`) now defaults to
  100 MiB instead of unlimited, and a new aggregate hourly budget
  (`config.syncLimitBytes`, default 1000 MiB across all peers) refuses further
  responses until the 60-minute period rolls over — mirroring the Rust node's
  `channel_transfer_limit_mb` / `channel_sync_limit_mb` defaults.
### Fixed
- **lxmf**: Peer-mesh distribution is now wired into the propagation node itself via a
  new `onStored` hook (`PropagationNodeOptions`), so messages stored through
  *any* ingest path — link Resources, in-process embedded-node submits, paper
  ingestion — are queued for distribution to peered propagation nodes.
  Previously only the link-Resource path distributed, so embedded-node
  submissions that bypassed the link (as Signal K's in-process deliverer does)
  sat in the store forever and were never offered to peers. Verified
  interoperable against a Python LXMF propagation node (LXMF 1.0.1):
  Signal K-style embedded submit → JS node peer sync → Python node → Python
  client delivery.
- **lxmf**: Newly established propagation-node peerings now get a retroactive backlog
  catch-up: all currently stored messages are marked unhandled for the new
  peer so they are offered on the next sync pass. Over-offering is safe — the
  peer only requests what it lacks via `/offer` — and this lets a node that
  stored messages before any peer existed (or before an upgrade) converge with
  peers it acquires later.
- **lxmf**: The propagation node now refuses an inbound propagation Resource whose data
  exceeds the per-sync limit it announces (`perSyncLimitKb` × 1000 B), as
  `LXMRouter.propagation_resource_advertised` does in LXMF 1.1.1 (rfed upstream
  5fd1fd8 brought its node in line with the reference). The cap is applied at
  advertisement time via the link's Resource size cap, so an oversized transfer
  never starts; previously every advertised Resource was accepted and ingested
  regardless of size. A failed propagation submit now also tears down the cached
  propagation link so the next submit opens a fresh one.

## [0.9.3] - 2026-10-03
### Added
- **core**: `TransportCore.prototype.recallOrSolicitIdentity(destinationHash, timeoutMs)` (work doc #39): recalls an identity or sends a path request and awaits the destination announce up to `timeoutMs`, throwing a typed `UnknownIdentityError` if unreachable. Concurrent calls for the same destination hash are deduplicated.
- **core**: `Reticulum.prototype.ready()` (work doc #39): resolves when persistor hydration and background services (such as interface discovery) complete.
- **core**: `UnknownIdentityError` (work doc #39): typed error subclassing `Error` thrown when identity solicitation fails or times out.
- **lxmf**: `LXMRouter.prototype.send(message, senderIdentity, options)` (work doc #39): supports an options bag `{ linkId, fallback = "opportunistic", solicit = true, timeoutMs }` with automated fallback escalation (DIRECT link -> opportunistic -> propagation store-and-forward) and identity solicitation via `recallOrSolicitIdentity`. Existing calls passing a bare `linkId` as 3rd parameter remain supported for backwards compatibility.
- **lxmf**: `Message` guarantees stable `timestamp` and `messageId` across repeated `serialize()` calls and delivery retries on the same instance, ensuring wire-level deduplication across retries.
### Changed
- **rfed**: `unwrapChannelMessage` now enforces the channel prelude **key binding**
  (RFed/SPEC.md, introduced upstream 2026-09-27): the prelude sender key's own
  `lxmf.delivery` destination hash must equal the `source_hash` taken verbatim
  from the LXMF tail, checked **before** the key is remembered in Reticulum's
  known-destinations cache; a mismatching post is rejected and nothing is
  cached. Previously the prelude key was remembered unconditionally — anyone
  who knows the channel name (the channel private key is derived from it) could
  overwrite a contact's cached key by posting with a claimed `source_hash`.
### Fixed
- **core**: The RNode interface detect timeout now defaults to 15 s instead of 5 s:
  ESP32-S3 boards (Heltec LoRa32 v3) reset when the host opens the serial
  port and can take over ten seconds to boot, so the shorter window made
  detect time out on healthy devices.
- **core**: The RNode detect-timeout error is now actionable: it reports whether the
  device sent any data at all during the wait, distinguishing a silent/wrong
  port ("no data received on the port — wrong port?" — e.g. `/dev/ttyUSB0`
  being another device on multi-USB systems) from a device that speaks but
  never answers the detect probe (still booting, or not RNode-compatible).
- **core**: `TransportCore.prototype.recallIdentity` now awaits persistor hydration if background loading is pending, avoiding boot-time identity recall race conditions (work doc #39).

## [0.9.2] - 2026-09-27
### Fixed
- **lxmf**: `LXMRouter.send()` no longer leaks inbound `data`/`resource` listeners on a
  reused cached DIRECT delivery link. The backchannel listeners
  (`_attachLinkMessageListeners`) were re-attached on every send to a cached
  link, growing the listener set until Node's EventTarget emitted
  `MaxListenersExceededWarning` (11 `data` listeners) and re-dispatching each
  inbound message once per attached copy. Listeners are now attached once per
  link and tracked in an `attachedLinks` set alongside the existing
  `identifiedLinks`/`directLinks` caches, and evicted when the link closes.

## [0.9.1] - 2026-09-27
### Fixed
- **rfed**: `PUBLISH_DATA_MAX` reduced 431 → 384: the historical value was derived from
  the *link* MDU, but the DATA publish path sends a **plain** packet to the
  destination — the Token envelope (ephemeral pubkey 32 ‖ iv 16 ‖ hmac 32)
  plus header and destination hash add 99 bytes over the PKCS7-padded
  payload, so a 431-byte publish packs to 531 bytes and overflows the 500 B
  MTU (Python RNS throws at pack time; on constrained interfaces the datagram
  is silently lost). The exact ceiling is 399 bytes; 384 keeps a
  block-aligned margin. Publishes of 385–431 bytes now correctly take the
  Resource path.

## [0.9.0] - 2026-09-21
### Added
- **core**: `Interface.optimiseMtu()` (work doc #34): the reference implementations'
  bitrate→MTU autoconfiguration table, opt-in via the `Interface.autoconfigureMtu`
  flag, together with the `Interface.hwMtu` field (`HW_MTU`). Transport-grade
  interfaces (backbone in `@reticulum/node`) opt in and call it at construct
  and spawn time, exactly like the reference's `optimise_mtu()` call sites.
- **core**: Instance-scoped caches (work doc #37, split-brain safety): `TransportCore`
  now owns the identity, ratchet and proof-receipt caches via `IdentityCache`
  (fresh maps per instance), with instance methods `rememberIdentity`,
  `recallIdentity`, `rememberRatchet`, `recallRatchet`, `trackReceipt` and
  `findReceipt` (`rns.transport.recallIdentity(…)`, …). The class-level
  statics (`Destination.knownDestinations` / `knownRatchets`,
  `PacketReceipt.receipts`) and the static cache methods
  (`Destination.remember`/`recall`/`rememberRatchet`/`recallRatchet`,
  `PacketReceipt.track`/`find`) are **removed** — a fragmented install (two
  physical copies of the package, which Node treats as separate module
  instances with divergent statics) no longer splits state when access goes
  through the instance. `Persistor` now requires the owning transport's
  cache maps (`knownDestinations`/`knownRatchets` options), and standalone
  `Destination.encrypt` with no attached interface layer falls back to the
  long-term key (no shared ratchet lookup).
- **core**: `CORE_INSTANCE_TOKEN` (a per-module-copy marker) and
  `warnIfFragmented(name, dependentToken, rns.coreInstanceToken)` so
  dependent packages can detect a fragmented install at first boot;
  `Reticulum#coreInstanceToken` exposes the instance's origin copy.
- **core**: Resource responses with metadata (§10.4 `x` flag), matching Python
  reference implementation: the sender option `metadata` on `Resource`
  prepends a `3-byte BE size ‖ msgpack(metadata)` prefix to the
  hashed/compressed/encrypted blob, and the receiver exposes the decoded
  value as `Resource.metadata` and strips it from `Resource.data` after the
  proof handshake. Needed for rngit `/git/fetch` bundle responses.
- **core**: `ResourceResponse` — a §11 request-handler response marker that always
  answers via the Resource pipeline with response metadata
- **core**: `Link.request()` option `onMetadata(metadata)` — delivers the decoded
  metadata of metadata-carrying resource responses to the caller
- **core**: `Direction` is now re-exported from the package root.
- **core**: `Link.request()` option `onProgress(info)` — transfer progress for
  Resource-backed request/response bodies:
  `{ direction: "request"|"response", loaded, total, segmentIndex,
  segmentTotal }` with approximate logical byte positions, per segment for
  split transfers. Sender-side Resources now emit `progress` events
  (unique parts delivered).
- **core**: `ResourceResponse` without metadata now answers through the ordinary
  msgpack-envelope path (its raw payload as the value) instead of sending
  metadata-less raw bytes, which the receiving side would have tried to
  decode as an envelope.
- **core**: Multi-segment (split) Resources (§10.3): payloads over
  `Resource.MAX_EFFICIENT_SIZE` (1 MiB - 1) transfer as sequentially
  advertised segments tied together by the first segment's hash
  (`o`), with the sender advancing to the next segment only after the
  current one's proof. The receiver reassembles via
  `SplitResourceAssembler` (exported) before routing the transfer to the
  §11 machinery or the `resource` event. A failed segment propagates the
  rejection to a pending `Link.request()` instead of timing out.
- **core**: Fixed `MicroMsgPack.encode` crashing on multi-megabyte binary values
  (spread-argument limits); bytes now append in bounded chunks.
- **core**: Fixed a `Resource` receiver-side bookkeeping leak: completed incoming
  resources stay registered until link teardown.
- **node**: **`BackboneInterface` / `BackboneClientInterface`** (work doc #34): the
  high-performance TCP interfaces used between transport nodes, wire-
  compatible with the Python reference `BackboneInterface` / `BackboneClientInterface`
  and speaking the same HDLC framing as the TCP interfaces. The backbone
  *profile* is what's new: a 1 Gbit/s nominal bitrate guess (vs 10 Mbit/s on
  plain TCP) driving interface prioritization and MTU autoconfiguration
  (`optimiseMtu()`), a 1 MiB frame-size cap, **fast-flapping protection**
  (connections from a remote IP that repeatedly live < 20 s are counted;
  beyond 5 grace flaps the IP is blocked for 12 h — state shared
  process-wide across all backbone listeners, all knobs configurable via
  `blockFastFlapping` / `fastFlappingThreshold` / `fastFlappingGrace` /
  `fastFlappingBlockTime`), and **discovery participation**
  (`supportsDiscovery = true`). Bind options: `listenIp`/`listenPort`
  (+ `port` alias), `device` (bind to a kernel interface), `preferIpv6`.
  Unlike the Python reference (Linux-only due to its `select.epoll`
  architecture — an implementation artifact, not a protocol requirement),
  the JS backbone interfaces work on any OS with TCP: the event loop already
  provides the single-threaded multiplexed I/O model. Registered in the
  interface registry as `backbone` / `backbone-client`. Python interop
  tests (both directions, plain and IFAC-protected) live in
  `test/interfaces/backbone_python.js` and are skipped when Python/RNS are
  unavailable.
- **node**: `Interface.optimiseMtu()` in `@reticulum/core`: the reference bitrate→MTU
  autoconfiguration table (opt-in via `Interface.autoconfigureMtu`),
  together with the `Interface.hwMtu` field (`HW_MTU`).
- **rngit**: Initial `@reticulum/rngit` package: an rngit-compatible client and
  isomorphic-git transport for Git repositories over Reticulum.
- **rngit**: `parseRemoteUrl` / `stringifyRemoteUrl` for `rns://<hash>/<group>/<repo>`
  remote URLs.
- **rngit**: `RngitClient` — connects to an rngit node (`git.repositories`
  destination), identifies, and speaks the `/git/list` and `/git/fetch`
  request protocol (msgpack maps with integer keys, status-byte responses,
  bundle Resources with response metadata).
- **rngit**: `createRngitTransport` — an isomorphic-git `http` plugin that bridges the
  git smart-HTTP protocol onto rngit requests, so stock
  `git.fetch`/`git.clone` work against `rns://` remotes.
- **rngit**: `fetch` / `clone` command wrappers accepting `rns://` remote URLs.
- **rngit**: Bundle v2 parsing (refs, prerequisites, packfile extraction).
- **rngit**: Packfile thin-base resolution: rngit fetch bundles exclude objects
  reachable from the client's `have` list, so their embedded packfiles can
  carry deltas against objects that are not part of the pack. Canonical
  git refuses to keep such thin packs in `objects/pack`, so before the
  pack is handed to isomorphic-git the transport resolves external delta
  bases from the local object store and re-emits a self-contained pack
  (`fattenPack`, `resolvePack`, `buildPack`, `applyDelta` and a minimal
  inflate decoder `inflateWithBounds`).
- **rngit**: Push support, mirroring the reference `git-remote-rns` flows:
  - `RngitClient.push({ ref, bundle?, sha?, force })` — the bundle form
    (`{local_ref, remote_ref, force, bundle}`) for new objects, and the
    direct `update_ref` operations form when everything reachable already
    exists on the node.
  - `RngitClient.deleteRef(ref)` — `/git/delete`.
  - The `push` command wrapper (isomorphic-git `git.push` semantics for
    `rns://` remotes, including `force` and `delete`).
  - The transport's receive-pack endpoint: parses the pushed commands and
    packfile, wraps the pack in a bundle v2 (`buildBundle`), answers with
    a `report-status` reply (side-band-64k framed when negotiated).
  - Deletions map to `/git/delete`; zero-object pushes take the direct
    `update_ref` path without a bundle transfer.
- **rngit**: Transfer progress: `clone`/`fetch` report isomorphic-git progress
  events (`Receiving objects`) while bundle resources download, `push`
  reports `Writing objects` while they upload. Split transfers aggregate
  completed segments with a converging total estimate.
- **rngit**: Live interop coverage (env-gated): the test suite can clone, fetch, push
  and delete against a real rngit node.
### Changed
- **core**: All internal cache access (transport announce ingestion, proof resolution,
  the `Persistor` wiring in `Reticulum`, WebRTC signaling) goes through the
  instance caches; `TransportCore` accepts an injected `IdentityCache` for
  sharing caches between transport instances.
- **core**: Renamed constants to match house style (real words, explicit units).
  Values and behavior are unchanged, except
  `Identity.TRUNCATED_HASHLENGTH` (128, bits) which is now
  `Identity.TRUNCATED_HASH_LENGTH` (16, **bytes**) — use sites no longer
  divide by 8. Other renames:
  - `Link.ECPUBSIZE` → `Link.EC_PUBLIC_KEY_SIZE`, `Link.LINK_MTU_SIZE` →
    `Link.SIGNALLING_SIZE`
  - Time-valued constants gained a `_SECS` suffix: `Link.KEEPALIVE_MAX`,
    `Link.KEEPALIVE_MIN`, `Link.KEEPALIVE_MAX_RTT`,
    `Link.RESPONSE_MAX_GRACE_TIME`, `Reticulum.DEFAULT_PER_HOP_TIMEOUT`,
    `TransportCore.PATH_REQUEST_MI` (also spelled out as
    `PATH_REQUEST_MIN_INTERVAL_SECS`), `TransportCore.PATH_REQUEST_GATE_TIMEOUT`,
    `Destination.PR_TAG_WINDOW`, and the `Interface` ingress-control timings
    (`IC_NEW_TIME`, `IC_BURST_HOLD`, `IC_BURST_PENALTY`,
    `IC_PR_BURST_COOLDOWN`, `IC_HELD_RELEASE_INTERVAL`)
  - `Resource.HEADER_MAXSIZE` → `Resource.HEADER_MAX_SIZE`
  - `RNodeInterface.REQUIRED_FW_VER_MAJ` / `REQUIRED_FW_VER_MIN` →
    `RNodeInterface.REQUIRED_FIRMWARE_MAJOR` / `REQUIRED_FIRMWARE_MINOR`
- **lxmf**: Cache access is now instance-scoped (work doc #37): the router and peers
  recall and remember identities/ratchets via `rns.transport` instead of the
  deprecated `Destination` class statics, so a fragmented install (two
  physical copies of `@reticulum/core` in one process) shares one state
  through the `Reticulum` instance. The router also warns at construction
  (`warnIfFragmented`) when it was bundled against a different physical copy
  of core than the provided `Reticulum` instance.
- **rfed**: Cache access is now instance-scoped (work doc #37): `RFedNode` / `RFedClient`
  recall identities via `rns.transport` instead of the removed `Destination`
  class statics, and `unwrapChannelMessage` now **requires** an `rns`
  (passed by `RFedClient`) so sender-identity caching travels through the
  `Reticulum` instance — a fragmented install (two physical copies of
  `@reticulum/core` in one process) shares one state. Both constructors
  warn (`warnIfFragmented`) when bundled against a different physical copy
  of core than the provided `Reticulum` instance.
- **node**: The `@reticulum/node` test suite now also runs under **Bun** (`npm run test:bun` in
  `packages/node`, included in the root `npm run test:bun`). Two Bun runtime
  incompatibilities were worked around:
  - `HttpPostServerInterface` now **drains (and discards) the remainder of an
    oversized request body before responding `413`** instead of destroying the
    request mid-stream: Bun's `node:http` server silently drops the response
    when the request body is left unconsumed (clients see a bogus `200`). The
    memory-protection goal is unchanged — bytes past the cap are never
    accumulated.
  - `LocalClientInterface` tests no longer rely on
    `server.removeAllListeners("connection")` removing the callback passed to
    `net.createServer()`, which Bun does not honor (the original listener kept
    consuming socket data); the adopting server registers its handler via
    `server.on()` so it can be swapped portably.
- **rngit**: Identity recalls during `connect()` go through `rns.transport` instead of
  the deprecated `Destination` class statics, and `connect()` warns
  (`warnIfFragmented`) when the client was bundled against a different
  physical copy of `@reticulum/core` than the provided `Reticulum` instance
  (work doc #37, split-brain safety).
### Fixed
- **core**: The discovery-stamp interop test no longer flakes: tampering a single
  stamp byte left a ~2⁻ᶜᵒˢᵗ chance of the flipped stamp still meeting the
  proof-of-work target, so the tamper loop now retries until the variant
  provably fails the cost check before asserting rejection.
- **rngit**: The bundled bz2 adapter failing on payloads that do not compress: the
  wasm module sizes its destination buffer from the input length and
  errors with `BZ_OUTBUFF_FULL` whenever compression would expand the
  data (small incompressible payloads, e.g. short push bundles). The
  adapter now returns the input unchanged in that case, which the
  Resource protocol already treats as "send uncompressed".
- **websocket-server-node**: The `wss://` client test no longer fails under **Deno**: it relies on
  `NODE_TLS_REJECT_UNAUTHORIZED = "0"` to skip verification of the self-signed
  test cert, which is a Node-only escape hatch — Deno's web-platform
  `WebSocket` has no runtime certificate bypass, so the test is skipped there
  (the Python-client interop test is unaffected; its fixture opts out of
  verification itself).

## [0.8.2] - 2026-09-19
### Added
- **rfed**: Link + Resource support for channel publishes, matching the reference
  node. `rfed.channel.publish` now accepts link requests: payloads at or
  under the link MDU (431 B) still arrive as a single fire-and-forget DATA
  packet, and anything larger is sent by `RFedClient` as a Resource over a
  link and ingested identically. Previously an oversized publish was
  fragmented into packets the node silently dropped.
### Changed
- **core**: `Destination.knownDestinations` entries are now named `KnownDestination`
  objects (`{ timestamp, packetHash, publicKey, appData }`) instead of
  positional array tuples — matching microReticulum's
  `Persistence::IdentityEntry` structure. `Destination.remember` /
  `Destination.recall`, the transport announce handler and the `Persistor`
  were adapted. Persisted identity records now encode as the 4-element
  msgpack array `[timestamp, packet_hash, public_key, app_data]` (the
  microReticulum `IdentityEntry` codec form); a trailing fifth element in
  previously-written records is ignored on load.
- **core**: Removed leftover conversational/debug comments and logging (a
  LINKREQUEST "CRITICAL dump" log, an announce payload-size debug log,
  "you are a bot" routing comments) and documented the packet-hash slicing
  (`getHashablePart`) against the spec instead.
- **core**: An announce payload that is too small to be a valid body (now a thrown
  error instead of a logged warning), and `Destination.remember` now compares
  cached fields by value (the previous reference comparison of `appData`
  always reported a change).
- **rfed**: `RFedNode`'s `/rfed/pull` handler now answers an unidentified caller with
  the bare msgpack integer `0xF0` (`ERROR_NO_IDENTITY`) and a malformed
  payload with `0xF4` (`ERROR_INVALID_DATA`), matching the reference rfed.
  Previously both returned an empty page `([], false)` — a client could not
  distinguish refusal from an empty deferred queue.
- **rfed**: `RFedClient.pull()` now throws on a numeric (≥ `0xF0`) node response
  instead of silently returning an empty result, so callers can re-identify
  on a fresh link.
### Fixed
- **core**: Ingress-control frequency sampling (`receivedAnnounce`,
  `receivedPathRequest`, `sentAnnounce`, `sentPathRequest` and the
  frequency windows they feed) now uses a high-resolution epoch clock
  (`performance.timeOrigin + performance.now()`, the equivalent of Python's
  `time.time()`). `Date.now()`'s 1 ms resolution made genuine
  sub-millisecond bursts read as a zero-span window, leaving PR/announce
  floods undetected by the burst latch (visible as flaky tests on fast
  runtimes such as Bun).

## [0.8.1] - 2026-09-19

## [0.8.0] - 2026-09-19
### Removed
- **core**: **Breaking:** the `@reticulum/core/src/lxmf/*` and `@reticulum/core/src/rfed/*`
  subpath exports are gone — use `@reticulum/lxmf` / `@reticulum/rfed`.
### Added
- **lxmf**: Initial release of `@reticulum/lxmf` — LXMF (Lightweight Extensible Message
  Format) messaging for reticulum-js, carved out of `@reticulum/core` (work
  doc #35). Same modules, same wire format, same public symbols as the former
  `@reticulum/core/src/lxmf/` subpaths: `LXMRouter`, `LXMessage`,
  `MessageStore`, `PropagationNode`, `LXMPeer`, paper messaging, announce-data
  helpers, and the `LXStamper` namespace.
- **lxmf**: Depends on `@reticulum/core`. Import from the package root:
  `import { LXMRouter, LXMessage } from "@reticulum/lxmf";`
  The generic PoW stamp primitives now live in
  `@reticulum/core`'s `utils/stamper.js`; the LXMF-specific validators
  (peering keys, propagation-node stamps) stay here.
- **rfed**: Initial release of `@reticulum/rfed` — rfed (Reticulum Federation) for
  reticulum-js, carved out of `@reticulum/core` (work doc #35). Same modules,
  same wire format, same public symbols as the former
  `@reticulum/core/src/rfed/` subpaths: `RFedNode`, `RFedClient`, `BlobStore`,
  `FedSync`, channel/stamp/notify/subscription helpers, and the
  `RFedConstants` namespace. Wire-compatible with the Rust `rfed` reference
  (protocol version 1).
- **rfed**: Depends on `@reticulum/lxmf` and `@reticulum/core`. Import from the package
  root: `import { RFedNode } from "@reticulum/rfed";`. The shared PoW stamp
  primitives now live in `@reticulum/core`'s `utils/stamper.js`.
### Changed
- **core**: **LXMF and rfed moved to their own packages** (work doc #35). The
  `src/lxmf/` and `src/rfed/` trees — messaging, propagation nodes, paper
  messaging, and the rfed federation stack — now live in `@reticulum/lxmf`
  and `@reticulum/rfed` (workspace packages depending on `@reticulum/core`).
  Import them by package name:
  `import { LXMRouter } from "@reticulum/lxmf";`
  `import { RFedNode } from "@reticulum/rfed";`
- **core**: The generic LXMF-style proof-of-work stamp primitives (`stampWorkblock`,
  `stampValue`, `stampValid`, `generateStamp`, the `WORKBLOCK_EXPAND_ROUNDS*`
  constants) moved to `src/utils/stamper.js` — they are shared by LXMF, rfed,
  and interface discovery at different work factors. Interface discovery now
  imports them from there; `@reticulum/lxmf` re-exports the full `LXStamper`
  namespace (including the LXMF-specific peering/propagation validators).
- **core**: `LinkStatus` is now exported from the package root (alongside `Link`) so
  dependent packages don't need a deep `src/transport/link.js` import.
### Fixed
- **lxmf**: **The same inbound message is now dispatched exactly once, no matter how many paths deliver it (Python `LXMRouter.lxmf_delivery`'s `has_message` check).** A sender retry, or the same message arriving over a link *and* again as an opportunistic packet *and* once more via a propagation-node sync (Sideband's auto outbox stores a copy whenever the direct delivery proof is lost or slow), dispatched a `message` event per arrival — so every handler ran N times and a single command produced several identical replies. Matching the Python reference (`locally_delivered_transient_ids` keyed by `LXMessage.hash` before the delivery callback fires, `has_message` to query it), `_dispatchMessage` — the single chokepoint behind link, opportunistic, propagation-sync, embedded-node local-delivery and paper-URI ingestion — now drops any message whose id was already delivered, recording each delivered id in a bounded in-memory cache (`locallyDeliveredMessageIds`, oldest-evicted past 4096 entries; Python persists its equivalent and prunes it after `MESSAGE_EXPIRY * 6` in the jobs loop). The new public `hasMessage(messageId)` mirrors Python `has_message`. Because propagation-node clients deduplicate inbound by message hash, a duplicate copy is still acked to the node so it is purged (`syncFromPropagationNode` counts it under `duplicates`, marks the transient id processed and includes it in the ack list — Python `message_get_response` acks every fetched message, duplicates included, and records `locally_processed` before attempting delivery). The transport still emits the opportunistic PROOF on decrypt before the dedup check, exactly like Python `delivery_packet`, so a retrying sender still sees its proof and stops retransmitting. Covered by `test/dedup.test.js`: a repeated link delivery dispatches once, a link + opportunistic cross-path pair dispatches once, distinct messages dispatch separately, and a synced copy of an already-delivered message is not re-dispatched but is acked and counted as a duplicate

## [0.7.2] - 2026-09-10
### Fixed
- **core**: **Zombie links: an initiator-side link whose peer vanished no longer stays ACTIVE forever.** The link watchdog's keepalive branch reset `lastInboundTime` after *sending* a ping, but liveness is measured from that very clock (`now >= lastInboundTime + staleTime`) — so a link that died without a LINKCLOSE (connection drop, interface loss, rnsd restart, peer going out of range) kept "sending" keepalives into the void, each one resetting its own staleness timer, and never tore down. Every subsequent `LXMRouter.send()` reused the cached `directLinks` entry (status still ACTIVE), silently encrypted the message to the dead link session, and reported success — messages vanished until the process was restarted (the "everything works after a restart, then the peer goes away for a while and LXMF stops arriving" pattern). Matching the Python reference (`Link.watchdog`: liveness counts only *inbound* traffic via `last_inbound`/`last_proof`; `send_keepalive` → `had_outbound(is_keepalive=True)` touches only `last_keepalive`), sending a keepalive no longer refreshes liveness, and a new `lastKeepaliveTime` field gates the ping cadence (Python `last_keepalive`) so a missing pong cannot cause a per-tick ping storm. A dead initiator link now tears down after `staleTime` (2 × the RTT-adapted keepalive interval), sending a LINKCLOSE on the way out exactly like the Python reference (`Link.STALE` → `__teardown_packet()` → CLOSED with TIMEOUT) so a still-reachable peer (asymmetric path loss) tears its own side down at once instead of waiting out its own staleness window; the LXMF router evicts it on `statuschange`, and the next send establishes a fresh link. Covered by three watchdog assertions: a severed peer tears the link down despite keepalive sends (with the LINKCLOSE on the wire), and a healthy link survives on ping/pong round trips

## [0.7.1] - 2026-09-09
### Fixed
- **core**: **Unresponsive paths no longer blackhole outbound traffic forever.** A route
  marked `UNRESPONSIVE` by a failed proof/link attempt was previously only
  *marked* — `sendPacket` kept routing packets into it while `hasPath()`
  stayed true, so `requestPathAuto` and the pre-link path wait never
  re-solicited, and delivery stayed broken until a process restart (the
  "works after start, then dies" pattern). Matching the Python reference
  (`Transport.expire_path` from the jobs-loop link check, and LXMF
  `process_outbound`'s "the link was never activated, retrying path
  request" / "trying to rediscover path" handling), `sendPacket` now expires
  an `UNRESPONSIVE` route before routing so the send degrades to the
  default-interface leaf broadcast and a fresh `path?` request or announce
  can rebuild the route; `requestPathAuto` and `LXMRouter._requestAndAwaitPath`
  treat an unresponsive path as unusable and re-request; and
  `LXMRouter._establishDirectLink` expires the route and re-requests the path
  when a link cannot be established, so the next attempt doesn't ride the
  dead route.
- **core**: **Opportunistic LXMF delivery is now observable, not fire-and-forget.**
  `sendPacket` returns the `PacketReceipt` it tracks for opportunistic
  CTX_NONE DATA (and `Destination.send` passes it through),
  `PacketReceipt.whenSettled()` exposes the terminal delivery outcome, and
  `LXMRouter._sendOpportunistic` awaits the recipient's PROOF — resolving on
  delivery and **rejecting** when the proof wait times out (the packet was
  silently dropped). This is the transport-level counterpart of Python
  LXMF's per-message delivery state, and gives callers (e.g.
  signalk-reticulum's direct-first / propagation-fallback deliverer) the
  failure signal they need to fall back instead of reporting success at
  framer-write time.
- **core**: De-flaked the rfed stamp-enforcement tests (`node.test.js`, `client.test.js`):
  with a low `stampCost` (8, minus 3 flexibility) the trailing bytes of an
  unstamped publish are validated as a stamp and pass the PoW check with
  probability 2⁻⁵, so the "under-stamped publish is silently dropped" tests
  failed about 3% of runs. They now use `stampCost: 24`, making an accidental
  pass negligible (2⁻²¹).
- **node**: **`LocalClientInterface` now sends shared-instance keepalive frames** (an empty HDLC frame every 5 s, mirroring the Python reference's `phy_keepalive` / `LocalClientInterface.send_keepalive`). A shared instance hosted on **Android** (rnsd under Termux, Sideband's daemon) treats every local client as a potentially-sleeping Android app: after `CLIENT_SLEEP_PAUSE_TIMEOUT` (12 s) without inbound traffic from the client, `LocalInterface.process_outgoing` under `pause_on_client_sleep` **silently drops every downstream packet** addressed to it — announces, path responses, link requests, and messages all vanish while the client looks perfectly connected. Python clients keep that window permanently refreshed with their 5-second `phy_keepalive` frames (enabled whenever the client itself runs on Android); the JS client had no application-level keepalive at all, so on an Android daemon a quiet JS client was starved of all mesh traffic. Verified with a real cross-implementation setup (Python rnsd 1.5.0 transport + TCP mesh peer + JS local client): before the fix the JS client received zero announces and its opportunistic DATA never arrived; with the 5 s keepalive it ingests every announce and its traffic is delivered and decrypted. The keepalive is on by default (harmless to non-Android daemons — the empty frame is shorter than a packet header and ignored by the HDLC unframer) and can be disabled with `keepaliveIntervalMs: 0`.

## [0.7.0] - 2026-09-06
### Added
- **core**: **Interface ingress burst control** (work doc #31 steps 1–2, mirroring
  Python `Interface` ingress control). The `Interface` base class now tracks
  rolling 48-sample announce / path-request arrival frequencies per
  interface (`receivedAnnounce` / `receivedPathRequest` / `sentPathRequest`
  + `incomingAnnounceFrequency` / `incomingPrFrequency` /
  `outgoingPrFrequency`) and detects floods with the Python reference's
  exact constants and latch/hold semantics (`shouldIngressLimit` /
  `shouldIngressLimitPr`: burst latches above 10 announces/s or 8 PR/s — 3/s
  for interfaces younger than 2 h — and holds for 15 s).
  `TransportCore` counts every validated inbound announce and every tagged
  inbound `path?` request toward the receiving interface's window, and drops
  unique-tag path requests while a PR burst is latched (the inline-processing
  equivalent of Python's `TC_INGRESS_LIMITED` traffic-class demotion).
- **core**: **Adaptive medium-path timeouts** (work doc #32, mirroring Python
  `Transport.lowest_interface_bitrate` / `medium_path_timeout` and
  `RNS.Reticulum.get_lowest_interface_bitrate` /
  `get_medium_path_timeout`). `TransportCore.lowestInterfaceBitrate` computes
  the slowest currently-online interface bitrate on read (no jobs loop on the
  leaf path, so no cached field); `TransportCore.mediumPathTimeout()` returns
  `2 * (MTU * 8 / max(lowest, MINIMUM_BITRATE)) + DEFAULT_PER_HOP_TIMEOUT`, or
  `0` when no online interface bitrate is known. `Reticulum.getLowestInterfaceBitrate()`
  / `getMediumPathTimeout()` expose the helpers at the API. These complete
  the medium-wide complement to the next-hop bitrate-adaptive timeouts from
  work doc #29; they become load-bearing for path-request / discovery
  deadlines (work doc #23 Phase 4).
- **core**: **Path-response announce cache** (`Destination.pathResponses`, Python
  `path_responses`): `announcePathResponse(tag)` now accepts the requesting
  PR's tag and caches the signed announce payload for
  `Destination.PR_TAG_WINDOW` (30 s); retransmitted requests with a seen tag
  reuse the cached payload instead of re-signing and re-rotating ratchets.
- **core**: **Held announces during announce bursts** (work doc #31 step 3, Python
  `Interface.hold_announce` / `process_held_announces`): while an announce
  burst is latched, announces for *unknown* destinations are buffered on the
  receiving interface instead of processed, then released one per 5 s
  (lowest hops first) once the burst quiets. Known destinations and
  destinations with an outstanding `path?` request bypass the hold.
  Buffered per interface up to `icMaxHeldAnnounces` (256); announces at ≥ 127
  hops are never held. Re-injection re-enters the normal inbound pipeline —
  hop count increments again and a re-latched burst simply re-holds, exactly
  as in the Python reference (including the unlatching evaluation still
  limiting). Driven by a lazy 5 s maintenance sweep on `TransportCore`
  (`_sweepTick`, Python `interface_jobs_interval`) that also culls stale
  path-request timestamps; the sweep timer is detached (`unref`) where
  available, mirroring Python's daemon jobs/release threads.
- **core**: **Path-request egress discipline** (work doc #31 step 4, Python
  `Transport.path_requests` + `PATH_REQUEST_MI`): `requestPath` now records
  a per-destination timestamp (feeding the held-announce waiting-request
  exemption) and samples each interface's outbound-PR frequency
  (`sentPathRequest`). New `requestPathAuto(destinationHash)` enforces the
  reference's automated-rediscovery discipline — no request while a path is
  known, at most one per `PATH_REQUEST_MI` (20 s) per destination — and the
  link-failure rediscovery in `Link`'s close handler now uses it, so
  application retry loops over dead links can no longer emit a `path?`
  request per failure. Timestamps expire after `PATH_REQUEST_GATE_TIMEOUT`
  (120 s).
- **core**: **Ingress-control observability** (work doc #31): `Interface.getStats()`
  now surfaces the flood-defense state mirroring the Python reference's
  rnstatus fields — live `incomingAnnounceFrequency` /
  `outgoingAnnounceFrequency` / `incomingPrFrequency` /
  `outgoingPrFrequency` readings, burst latch state
  (`announceBurstActive`/`Activated`/`Count`, `prBurstActive`/`Activated`/
  `Count`), and held-announce bookkeeping (`heldAnnounces`, releases,
  cap-drops). `prBurstDrops` counts unique-tag path requests dropped while a
  PR burst was latched (the inline equivalent of Python's `rxqild` queue-drop
  counter). New `sentAnnounce` outbound tracking (sampled by
  `TransportCore.broadcast` for ANNOUNCE packets) completes the rnstatus
  frequency quartet; all fields are additive to `InterfaceStats` and RNode's
  telemetry snapshot inherits them via its `super.getStats()` spread.
- **core**: **`TransportCore.hashlistMaxsize` raised from 50,000 to 1,000,000** (Python
  `Transport.hashlist_maxsize`) — the dedup ring now matches reference scale
  (entries are full packet-hash hex strings; the memory trade is bounded by
  the same double-buffer culling as upstream).
- **core**: **PR burst unlatch hysteresis** (sync with upstream "Improved PR ingress
  limiter"): a latched PR burst now needs `IC_PR_BURST_COOLDOWN` (3) + 1
  consecutive quiet evaluations to unlatch after the 15 s hold, and any
  above-threshold evaluation resets the cooldown — anti-flapping at the
  burst-frequency boundary. The announce limiter is unchanged (upstream
  applies the cooldown to the PR limiter only).
- **core**: **Node-global ingress-control config.** The `Reticulum` constructor now
  accepts an `ingressControl` block (`icBurstHold`, `icBurstFreqNew`,
  `icBurstFreq`, `icPrBurstFreqNew`, `icPrBurstFreq`, `icNewTime`,
  `icBurstPenalty`, `icHeldReleaseInterval`) applied to every interface at
  `addInterface` — mirroring the Python reference's `[reticulum]`-section
  `ic_*` options, which have no per-interface form. Absent keys keep the
  Python constants; per-instance programmatic control (e.g.
  `iface.ingressControl = false`) still works. Deliberately **not** added to
  the interface configuration schemas, since these are node-scoped, not
  interface constructor options. `AutoInterface` spawned peers inherit the
  parent's settings (Python `spawn_peer` parity).
- **core**: **`TransportCore.maxPrTags` raised from 256 to 32,000** (Python
  `Transport.max_pr_tags`), with the tag ring switched from an O(n)-scan
  array to an insertion-ordered `Set` for O(1) dedup/eviction.
- **core**: **Per-interface protocol-violation tracking** (RNS 1.5.0 re-sync, work
  doc #31 update #9). The `Interface` base class now counts three classes of
  malformed-traffic events — `protocolViolations` (invalid announce
  signature, tagless path request, oversized PR tag), `ifacViolations`
  (IFAC size/flag failures in `_openRaw`), and `packetFilterHits` (duplicate
  non-announce packets) — via new `protocolViolation()` / `ifacViolation()` /
  `packetFilterHit()` helpers, all surfaced in `getStats()` and
  `InterfaceStats`. `TransportCore` wires the transport-side detection:
  invalid-announce-signature → `protocolViolation`, tagless / oversized-tag
  path requests → `protocolViolation`, duplicate non-announce packets →
  `packetFilterHit`.
- **core**: **In-flight path-request tracking split from the egress gate** (RNS 1.5.0
  `Transport.inflight_path_requests`, work doc #31 update #9). `requestPath`
  now records the destination in a separate `inflightPathRequests` map
  (cleared on matching announce receipt, culled by the sweep past
  `PATH_REQUEST_GATE_TIMEOUT`), distinct from the egress `PATH_REQUEST_MI`
  gate (`pathRequests`). The held-announce waiting-request exemption now
  keys off `inflightPathRequests`, so a freshly-arrived announce for a
  destination we just asked about is no longer held — while the MI gate still
  prevents re-requesting it within 20 s. The sweep's graceful-shutdown check
  now drains both tables.
- **core**: **Early excessive-hop rejection on send** (RNS 1.5.0): `sendPacket`
  returns early without emitting when `packet.hops >= PATHFINDER_M` (128),
  preventing a leaf from propagating a packet that would be immediately
  dropped downstream.
- **core**: **Operator LXMF address in discovery announces** (RNS 1.5.0
  `OP_ADDR = 0xf0`): `parseDiscoveryAnnounce` now recognizes the optional
  `OP_ADDR` field in the discovery app-data map and surfaces the 16-byte
  operator LXMF address as `operator_lxmf_address` (hex) on the parsed
  record. A nil or absent `OP_ADDR` is fine; a non-bytes or wrong-length value
  is treated as a discovery protocol violation (parse returns `null`).
### Changed
- **core**: **rfed channel stamps now use the standard LXMF stamper.** The interim
  compatibility workaround that mirrored `reticulum-rust`'s stub `LXStamper`
  (iterated SHA-256 workblock, sequential `u128` nonce search) has been
  removed now that the memory-hard HKDF workblock fix has landed upstream
  (https://github.com/jrl290/Reticulum-rust/pull/2).
  `rfed/stamp.js` is again a thin wrapper over `lxmf/stamper.js` at rfed's
  16 expansion rounds: stamps minted by either side now cross-validate with
  Python LXMF and fixed Rust nodes. Public API
  (`channelStampWorkblock` / `generateChannelStamp` / `validateChannelStamp`)
  is unchanged, but stamps generated against the old stub workblock are no
  longer valid (nor are ours on unfixed Rust nodes) — a protocol-level change,
  not an API one.
- **core**: **`lxmf/stamper.js#generateStamp` no longer claims to return `null`.** The
  random-trial search loops until a stamp meets the cost, so the `|null` in
  the return type was dead documentation; callers
  (`LXMRouter`, `LXMPeer`) had unreachable null checks, now removed.
### Fixed
- **core**: **Interfaces can transmit again after a connectivity drop and recovery.**
  Reconnecting client interfaces (TCP client, local client, WebSocket
  client, WebRTC) replace their readable/writable streams on every
  re-establishment and drop their stale packet writer, but the transport
  acquired the writer exactly once at `addInterface` time and never
  re-acquired it — after the first reconnect the interface was permanently
  silenced for the transport: `broadcast()` silently skipped it (announces
  and `path?` requests never left the node again, so peers never re-learned
  a path back) and routed sends threw `Interface ... has no packet writer`.
  A typical casualty is a node peered with a local rnsd over a TCP client
  interface: any network hiccup between the two machines (wifi roaming,
  reboot, power cycle) killed all communications until process restart,
  even though the interface itself reconnected cleanly.
  `TransportCore.addInterface` now re-acquires the packet writer on every
  interface `connected` event (and tolerates stream-less interfaces whose
  `writable` getter throws). Added connectivity lost/regained tests at
  both levels: transport-vs-fake-interface (broadcast + routed sends across
  a drop/reconnect) and an end-to-end TCP test against a raw server standing
  in for rnsd.
- **core**: **RNode detect handshake now re-probes while waiting** for the detect
  response instead of sending the query once. ESP32-based boards (Heltec,
  T-Beam, ...) reset when the host opens the serial port (a DTR/RTS glitch
  through the auto-reset circuit) and can still be booting when the one-shot
  probe arrives — the probe is lost and the interface times out with
  `detect timed out` forever (every reconnect re-opens the port and resets the
  device again). The Python reference sends the query once (and rnodeconf,
  the reference tool for this hardware, sleeps 2.5 s before probing); the
  interface now re-sends the detect query every 500 ms during the detect
  window, which is idempotent on the wire and detects the device as soon as
  it finishes booting. Also detached the interface in the
  `detect timeout aborts` test so its background reconnect loop no longer
  keeps the test process alive.

## [0.6.5] - 2026-08-12
### Added
- **core**: **RFed raw (non-LXMF) channel payloads.** The RFed spec treats the
  `inner_blob` opaquely — the node never decrypts or inspects it — so any
  self-describing payload can be carried, not just LXMF. New
  `wrapRawChannelMessage` / `unwrapRawChannelMessage` codecs (in
  `src/rfed/blob.js`) build the same RTID prelude (magic + sender public key)
  but skip LXMF serialisation entirely, saving ~111 bytes of framing per
  message. This matters for MTU-constrained applications (e.g. Dacar deltas,
  which are self-signed and self-addressed and otherwise overflow the 500-byte
  RNS MTU when wrapped in LXMF). `RFedClient` gains `subscribeRaw` /
  `publishRaw` for the raw path, and the `listen` callback now receives a
  `kind: "lxmf" | "raw"` discriminator so a single client can mix LXMF and
  raw channels. The node is unchanged (it routes `inner_blob` opaquely).

## [0.6.4] - 2026-08-12
### Fixed
- **core**: **`Reticulum.registerDestination()` now correctly binds destinations to the transport layer.** A line calling `transport.bindLocalDestination(destination)` was accidentally commented out on July 3, 2026 (commit `e29408cab`), causing all registered destinations to not receive inbound packets. This included LINKREQUEST packets, preventing nodes from accepting link requests. The line is now uncommented, restoring proper inbound packet routing for all registered destinations.
- **core**: **RFed publish destination documentation added.** The publish endpoint (`rfed.channel.publish`) intentionally does not accept link requests even though the JavaScript implementation technically could. This design decision maintains spec compatibility with the Rust `rfed` reference implementation, which does not support links on publish. Both the node and client now include comprehensive documentation explaining this rationale: RFed is designed for small fire-and-forget messages within the network MTU (~500 bytes); for larger transfers, use a direct link outside the RFed protocol.

## [0.6.3] - 2026-08-11
### Added
- **core**: **rfed auto-sync is now testable end-to-end.** New `test/rfed/fed_sync.test.js`
  covers peer tracking, backoff (`syncOk`/`syncErr`), static-peer seeding, and
  pruning; a new `RFedNode` integration test drives `syncPeers()` over the
  loopback mesh (seeded static peer → `FedSync.tick()` → `syncWithPeer` →
  ingest → local fanout) — closing the "Full auto-sync tests pending" gap
  noted in 0.6.2.
### Changed
- **node**: **`rfed` CLI now uses the `FedSync` auto-sync engine** instead of a manual
  `--sync-peer` loop. The runner periodically calls `RFedNode.syncPeers()`,
  which drains all peers due for sync (discovered `rfed.node` announces **and**
  seeded static peers) with exponential backoff — matching the Rust `tick_sync`
  main-loop behaviour. New flags:
  - `--sync-tick-interval <sec>` — `FedSync` tick period (default 30s).
  - `--from-static-only` — only track configured `--sync-peer` hashes and
    ignore discovered peers (Rust `--from-static-only`; default off).
  - `--sync-peer <hex>` is now seeded as an immediately-due static peer
    (fires on startup) rather than polled on a fixed cadence.
  - `--sync-interval` now applies only to the LXMF propagation peer sync.
### Fixed
- **core**: **JSR documentation score: module docs & symbol coverage.** The `@reticulum/core`
  package now scores 100% on both JSR doc checks ("Has module docs in all
  entrypoints" and "Has docs for most symbols"). Three root causes were addressed:
  - `@file` tags were replaced with `@module` tags so deno_doc recognizes
    them as module-level documentation for every entrypoint.
  - Typedefs (`@typedef`) and enums (`@enum`) without description text produced
    undocumented typeAlias/namespace symbols; descriptions were added to all
    affected typedefs and enums.
  - A new `scripts/fix-dts.mjs` post-generation step (run automatically via
    the `types` npm script) fixes two tsc 6.x `.d.ts` generation quirks:
    (1) `@module` JSDoc is not preserved when imports appear between the JSDoc
    and the first declaration, and (2) `@enum`/`@namespace` JSDoc is attached
    to the `type` declaration but not the `namespace` declaration (tsc splits
    `@enum` into `type` + `namespace`). The script copies JSDoc to both.
- **core**: **rfed `FedSync` now honours `fromStaticOnly`** (mirrors Rust
  `from_static_only`). Previously the JS engine tracked *only* static peers
  whenever any were configured, diverging from the Rust default (`false` →
  track all discovered `rfed.node` peers). A new `fromStaticOnly` option makes
  the behaviour explicit; the default (`false`) now tracks every announced
  peer while still seeding static peers for immediate sync.
- **core**: **`RFedNode.start()` now seeds static peers and sets the local node hash**
  on its `FedSync` engine (Rust `set_local_node_hash` + `seed_static_peers`).
  The `localNodeHash` was previously left `null` after construction (a latent
  bug; harmless only because `_onAnnounce` filters self-announces earlier),
  so a self-announce could in principle be tracked as a peer.

## [0.6.2] - 2026-08-11
### Added
- **core**: **`Transport.onAnnounce(app, aspect, callback)`** — convenience wrapper for
  aspect-filtered announce handling. Only emits callbacks for announces matching
  the given `app.aspect`. Returns an unsubscribe function. Similar to Python
  Reticulum's `Transport.register_announce_handler` with an `aspect_filter`,
  while keeping Reticulum.js's EventTarget-based architecture.
  - Example: `const unsubscribe = rns.transport.onAnnounce("rfed", "node",
    (detail) => { console.log("RFed peer:", toHex(detail.destinationHash)); });`
- **core**: **rfed automatic sync infrastructure** — announce handling infrastructure in
  place (`RFedNode._onAnnounce()` filters by `rfed.node` nameHash and tracks
  peers via `FedSync.peerHeard()`). Full auto-sync tests pending test
  `LoopbackTransport` fix to emit announce events in the correct format
  (nameHash/appData extraction from announce payload).
- **core**: **JSR symbol-doc coverage gate** (`scripts/jsr-doc-coverage.mjs`): a
  `deno doc`-based enumerator of each package's public API that reports which
  exported symbols lack a doc *description* and, with `--min 80`, fails below
  the threshold. Calibrated to match JSR's "has docs for most symbols" metric
  exactly. Wired into the release checks (deno-gated); packages with fewer than
  five public symbols are reported but not gated (their % is structurally
  volatile).
### Changed
- **core**: **Symbol-documentation coverage lifted past the JSR 80% threshold.** A JSDoc
  block with only tags (`@enum`/`@typedef`+`@property`/`@returns`) and no
  leading description does **not** count as documented for JSR. Added leading
  descriptions to: `ResourceStatus`, `PeerState`, `getLogLevel`, the
  `MessageStore` class and `MessageStoreOptions`, five `base.js` event/stats
  typedefs, and the `LXMFConstants`/`LXStamper`/`RFedConstants` namespace
  re-exports. The local proxy reports core at 92% (the residual gaps are tool
  artifacts, not real undocumented code: `deno doc` can't read
  `webrtc/signaling.d.ts`, and barrels expose no symbols).
- **core**: **RFedNode fedSync initialization** — `RFedNode` now initializes `FedSync` in
  the constructor with optional static peers and tracks peer state for automatic
  sync via `syncPeers()`. Matches Rust reference pattern for periodic peer
  discovery and sync scheduling.
- **webrtc-node**: **Documented the re-exported `RTCPeerConnection`**: added a doc comment on the
  `export { RTCPeerConnection }` statement describing the package's intent. The
  symbol's declaration lives in `werift`, so `deno doc`/JSR read werift's own
  doc for the type (this local comment documents intent rather than moving the
  package's 50% symbol-doc figure, which is structural to the single external
  re-export).
- **websocket-server-node**: **Documented the `WebSocketServerInterfaceOptions` typedef**: added a leading
  description (it previously had only `@property` tags, which JSR does not count
  as documented). Local JSR-doc proxy now reports 100% symbol coverage.

## [0.6.1] - 2026-08-05
### Added
- **core**: **JSR entrypoint guard** (`scripts/check-jsr-entrypoints.mjs`, wired into the
  root `test` script as `check:jsr`): fails the build when any `jsr.json`
  entrypoint lacks a leading module doc or a `/* @ts-self-types="…" */` pointer
  to its generated `.d.ts`. This is the offline, root-cause check for the slow-
  type regressions below — a forgotten pointer turns the entrypoint into an
  `unsupported-javascript-entrypoint` slow type that caps the package's JSR
  score at ~70%. Runs in every `npm test` (local, CI, release checks); when the
  generated `types/` is present it also verifies the referenced `.d.ts` was
  actually emitted.
### Fixed
- **core**: **JSR publish of `@reticulum/node` blocked by unresolved deep imports**:
  the JSR `exports` map was missing the subpaths that `@reticulum/node`
  deep-imports for LXMF and rfed persistence (`src/lxmf/index.js`,
  `src/lxmf/message_store.js`, `src/rfed/index.js`). JSR enforces `exports`
  strictly (unlike npm, where a bare `main`/`types` allows any deep import),
  so `deno publish` failed building the `@reticulum/node` module graph with
  `Module not found "…/@reticulum/core/src/lxmf/message_store.js"`. Added
  those three subpaths to the JSR `exports` map.
- **core**: **`@reticulum/core` JSR score regression — slow types & a missing module
  doc**: the three entrypoints added above (`src/lxmf/index.js`,
  `src/lxmf/message_store.js`, `src/rfed/index.js`) and
  `src/webrtc/signaling.js` lacked the `/* @ts-self-types="…" */` pointer to
  their generated `.d.ts`, so JSR flagged all four as
  `unsupported-javascript-entrypoint` slow types — and a package with slow
  types cannot score above ~70% (the score dropped to 64%). Added the pointers
  to all four, and moved `signaling.js`'s `/** @file … */` block above its
  imports so JSR counts it as the module doc. `jsr publish --dry-run` now
  reports zero warnings.

## [0.6.0] - 2026-08-05
### Added
- **core**: **Interface gravity & link path-rebalancing** (work doc #30):
  - **Interface gravity** (`Interface.gravity`, Python `Interface.gravity` /
    `RNS.Transport` gravity tie-break): a per-interface path-preference weight.
    When the same announce emission is heard on multiple interfaces, a
    higher-gravity interface now replaces a same-emission path (`addOrUpdateRoute`,
    Transport.py ~l.1836-1844) — without disturbing newer emissions or the
    liveness state. The `Interface` base gained a `gravity` field (default
    `null`), `gravity` in the config schema and `getStats()`, and `Reticulum`
    gained `static DEFAULT_GRAVITY` (0) plus a `default_gravity` config option
    applied to interfaces that don't specify one.
  - **Link path-rebalancing at the terminus** (`Link.expected_hops` /
    `rebalanced`, `RNS.Transport.ALLOW_LINK_PATH_REBALANCE`): when a link
    handshake's packets traverse a different hop count than the routing table
    predicted, the terminus now corrects both its own estimate and the path
    table's hop count (Transport.py ~l.2276-2310). `Link` gained
    `expectedHops`/`rebalanced` fields, `static ALLOW_LINK_PATH_REBALANCE`
    (default on), and `RoutingTable`/`TransportCore` gained `setHops`/
    `setPathHops`. New code paths are guarded so transports without these APIs
    (e.g. test mocks) are unaffected.
- **core**: **Path-health state & bitrate-adaptive timeouts** (work doc #29): path
  liveness tracking plus proof/link timeouts that scale with the next-hop
  interface bitrate, mirroring `RNS.Transport` (`first_hop_timeout`,
  `extra_link_proof_timeout`, `mark_path_*`, `path_is_unresponsive`,
  `expire_path`). Leaf-relevant only — relay-side transitions arrive with the
  transport-node effort (#23).
  - `RoutingTable` gained a per-route `state` (`PathState.UNKNOWN` /
    `UNRESPONSIVE` / `RESPONSIVE`, matching `Transport.STATE_*`),
    `markState`/`getState`/`pathIsUnresponsive`/`expireRoute`, and the
    `path_is_unresponsive` replay gate in `addOrUpdateRoute` (Transport.py
    ~l.1887): a repeated announce is accepted on a dead path so an
    alternative next hop can be tried. A path replaced by a fresh announce
    resets to `UNKNOWN` (`mark_path_unknown_state`).
  - `TransportCore` gained `firstHopTimeout(destHash)` =
    `MTU*8/bitrate + DEFAULT_PER_HOP_TIMEOUT`, `establishmentTimeout(destHash)`
    = `firstHopTimeout + PER_HOP*max(1,hops)`, `extraLinkProofTimeout(iface)`,
    and `markPathResponsive`/`markPathUnresponsive`/`markPathUnknown`/
    `pathIsUnresponsive`/`expirePath` wrappers. `Reticulum.MTU` (500),
    `Reticulum.DEFAULT_PER_HOP_TIMEOUT` (6) and
    `Reticulum.getFirstHopTimeout(destHash)` added for upstream API parity.
  - `PacketReceipt` gained a proof-wait `startTimeout(ms)`/`clearTimeout()`;
    `sendPacket` now arms it with `firstHopTimeout` and wires the `failed`
    callback to `markPathUnresponsive`, while a validated PROOF flips the path
    `RESPONSIVE`.
  - `Link`: a pending link that closes without ever activating now expires the
    path and re-requests it (Transport.py ~l.538-541 leaf branch); `whenActive()`
    defaults to the bitrate-adaptive `establishmentTimeout` instead of a fixed
    15 s. Both are guarded so lightweight/mock transports without the
    path-health API are unaffected.
- **core**: **IFAC (Interface Authentication Code) support** (work doc #28):
  per-interface packet authentication/sealing, cross-checked byte-for-byte
  against the Python reference (`RNS 1.4.2`). Both endpoints sharing a
  `network_name` / `passphrase` get every packet signed, IFAC-flagged and
  XOR-masked; mismatched keys silently drop.
  - New `core/ifac.js`: `IFAC_MIN_SIZE`/`IFAC_SALT` constants,
    `deriveIfac(netname, netkey)` (reproduces `RNS.Reticulum` interface setup:
    double `full_hash` → HKDF over `IFAC_SALT` → `Identity` + signature), and
    `seal`/`open`/`hasIfacFlag` operating on raw wire bytes
    (`RNS.Transport.transmit`/`inbound`).
  - `Interface` (base) gained the `ifacNetname`/`ifacNetkey`/`ifacSize`/
    `ifacIdentity`/`ifacKey`/`ifacSignature` fields, an `ifacEnabled` getter,
    lazy memoised `_ensureIfacMaterial()`, and `_sealRaw(raw)`/`_openRaw(raw)`
    helpers that enforce the flag-presence rules (an IFAC interface drops a
    flag-clear packet; a plain interface drops a flag-set packet). The config
    schema declares `networkName`/`passphrase`.
  - IFAC is wired into the byte pipeline of every interface (Option A: seal at
    the serialize chokepoint, open at the deserialize chokepoint): the KISS/HDLC
    framers take optional async `sealRaw`/`openRaw` hooks, and the direct
    interfaces (WebSocket, RNode, WebRTC, HTTP, UDP, AutoInterface peer) call
    the helpers inline. Spawned sub-interfaces (TCP server, AutoInterface,
    HTTP server, WebSocket server) propagate `networkName`/`passphrase`/
    `ifacSize` to their children and re-derive — mirroring `AutoInterface.py`.
  - The previous incorrect framer `ifacSize` slicing (`slice(2 + ifacSize)`, no
    masking/verification, in the wrong layer) is removed.
  - `Identity.fromPrivateKey(bytes)`: builds a full identity from the 64-byte
    private-key form, deriving public keys via JWK export — the JS analog of
    Python `Identity.from_bytes`/`load_private_key`. `crypto/keys.js` gained
    `derivePublicKeyFromPrivate`.
  - `Reticulum.IFAC_MIN_SIZE`/`IFAC_SALT` re-exported for upstream API parity.
  - Tests cross-check the derived key/signature and a sealed packet
    byte-for-byte against RNS 1.4.2, plus integration tests through the real
    KISS/HDLC framer streams and the `Interface` helpers (round-trip, flag
    enforcement, mismatch drop, default `ifacSize`).
- **core**: **LXMF propagation-node runner support** (work doc #27): persistence,
  configurable limits/TTLs, and autopeering so a propagation node can run as a
  standalone daemon (alongside rfed).
  - `MessageStore` gained `storageLimitBytes` (weighted eviction, mirroring
    Python `get_weight` cull) + optional `messageTtlSecs`; new `prune()` +
    `totalBytes`; and `exportRecords()`/`importRecords()` persistence seams.
  - `PropagationNode` accepts `storageLimitBytes`/`messageTtlSecs`/`store`
    options and gained `tickMaintenance()`.
  - `LXMRouter.enableAutopeer(maxPeeringCost)`: auto-`peer()` with discovered
    `lxmf.propagation` nodes whose advertised peering cost is within the
    threshold (Python `lxmd` autopeer).
- **core**: **rfed configurable TTLs**: `RFedNode` now takes `blobTtlSecs` (default 30d)
  and `deferredTtlSecs` (default 7d) instead of hardcoding them (work doc #27).
- **core**: **rfed (Reticulum Federation) Phase 6** — backup failover (work doc #25,
  SPEC §11). Chain-of-custody subscriber backup: a primary periodically pushes
  its `(subscriber, channel)` pairs to a designated backup; the backup holds
  them suppressed while the primary is reachable and takes over delivery when
  it goes silent. Wire-compatible with the Rust `rfed` reference.
  - `SubscriptionTable` gained `subscribeBackup()`, `backupEntriesForTick()`,
    `pruneStaleBackups()`; `exportRecords()`/`importRecords()` now serialize
    `ownerNodeHash` (backup entries carry no subscriber identity — they're
    pull-served).
  - `RFedNode` gained a `/rfed/backup/push` handler (signed
    `[pairs, pubkey, sig]`; derives the owner's `rfed.node` hash; honors
    `trustedBackupPeers`), a `tickBackupDelivery()` driver (resolve backup →
    drain + push → prune stale → failover → chain re-push), and fanout
    suppression of backup subs while the owner is reachable. New config:
    `primaryNode`, `secondaryNodes`, `ownerOfflineSecs` (90),
    `trustedBackupPeers`. Auto-selection from federation peers (Rust priority 5)
    is omitted — only configured primary/secondary targets are used.
- **core**: `WebSocketClientInterface` gained an `ssl` option (mirrors the Python
  reference `ssl` config key) that builds a `wss://` dial URL from `host`/`port`.
  The standard `WebSocket` API then negotiates TLS from the scheme. Needed for
  browser apps running in a secure context (HTTPS), which cannot open `ws://`.
  An explicit `url` scheme always takes precedence.
- **core**: **rfed (Reticulum Federation) Phase 2** — the federation node
  (work doc #25). `RFedNode` (`rfed/node.js`) brings up the modern split
  destinations (`rfed.node`, `rfed.channel.{subscribe,unsubscribe,publish,
  pull}`) on a Reticulum instance and implements the core ingest/serve loop,
  wire-compatible with the Rust `rfed::destinations` handlers:
  - `/rfed/send` (the publish destination's DATA callback) validates the PoW
    stamp (when `stampCost` is set), strips it, stores the inner blob in a
    `BlobStore`, and fans it out live to present subscribers (deferring the
    rest).
  - `/rfed/subscribe` / `/rfed/unsubscribe` verify the signed
    `[channel_hash, pubkey, sig]` payload and record/drop the subscription;
    subscribe replies `[true, stamp_cost|nil]` (`0`/`nil` = stamping disabled).
  - `/rfed/pull` drains one page (`pullPageSize`, default 25) of the caller's
    deferred queue for a channel and returns `[[[channel_hash, blob], …],
    more_pending]`.
  - Subscriber presence is tracked from `rfed.delivery` announces; deferred
    blobs are flushed when a subscriber's `rfed.delivery` announces (SPEC §7
    trigger 1) and drained on `/rfed/pull` (trigger 2).
  Three in-memory stores back it: `BlobStore` (`rfed/blob_store.js`, Rust API
  + 30-day TTL / capacity eviction), `SubscriptionTable` (`rfed/subscription.js`,
  keeps the subscriber `Identity` inline + precomputed `rfed.delivery` hash for
  fanout), and `DeferredQueue` (`rfed/deferred_queue.js`, paged
  `drainChannelBatch`). All are web-platform pure JS; a filesystem-backed
  adapter + production runner will live in `@reticulum/node`. Exposed at the
  package entry point. Covered by a loopback-mesh suite (live fanout, two-client
  relay, deferred→pull, deferred→announce-drain, stamp enforcement, unsubscribe,
  blob-store ingest).
- **core**: **rfed (Reticulum Federation) Phase 3** — fanout + deferred delivery
  completion (work doc #25):
  - `RFedNode.tickMaintenance()` prunes expired blobs (30-day TTL, SPEC §5)
    and deferred-queue entries (7-day TTL, SPEC §7); a runner calls it hourly.
  - `BlobStore.pruneOlderThan(maxAgeSec)` is the public prune hook (the store
    also self-prunes opportunistically on ingest).
  - `RFedNode` accepts a `config.policyFor(subscriberHash)` callback (mirrors
    Rust `NodeConfig::policy_for`); the per-subscriber deferred-queue cap is
    read from it, so a `@reticulum/node` runner can drive VIP tiers from real
    config. Defaults to the flat configured `deferredQueueLimit`.
  (Backup-subscription suppression — “skip backups whose owner is online” —
  stays deferred to the Phase 6 backup-failover work.)
- **core**: **rfed (Reticulum Federation) Phase 4** — inter-node peer sync
  (`rfed/sync.js`, work doc #25). `rfed.node` now serves the SPEC §4 sync
  paths and `RFedNode.syncWithPeer(peerHash)` drives a full sync session over
  a Reticulum link, wire-compatible with Rust `rfed::sync`:
  - `/rfed/offer` returns the node's full blob-store manifest
    (`[[channelHash, messageId], …]`); the caller's offered IDs are accepted
    but unused.
  - `/rfed/get` encodes the requested blobs into the §3 stream
    (`channel_hash(16)‖message_id(16)‖len(4 BE)‖blob`, repeated), honouring the
    optional per-session `config.transferLimitBytes` cap.
  - `syncWithPeer` does OFFER → `gapFromPeer` (channels we subscribe to, don't
    hold) → MESSAGE_GET → ingest each blob under its upstream message id, then
    fan out to local subscribers. Idempotent: re-syncing pulls nothing new.
  Sync ingest stores stamp-stripped blobs verbatim (the origin node validated
  and stripped on first ingest); no stamp re-check, matching Rust. Pure codec
  + manifest/gap helpers are exported for reuse.
- **core**: **rfed (Reticulum Federation) Phase 5** — notify wake-ups (`rfed/notify.js`,
  work doc #25). When a blob is deferred for an offline subscriber, the node
  sends a lightweight §9.3 wake packet to each notify relay the subscriber has
  registered, so a relay (APNs/FCM/UnifiedPush bridge) can poke the device:
  - `/rfed/notify/register`, `/rfed/notify/unregister`, `/rfed/notify/clear`
    are served on the legacy `rfed.notify` destination, with register/
    unregister also on the split `rfed.notify.register`/
    `rfed.notify.unregister`. Commands are signed
    `[bin(command), bin(64) pubkey, bin(64) sig]` (the shared
    `verify_signed_payload` contract); the command is the modern
    `[op, relay_hex|nil, bin(16) channel_hash|nil]` or the legacy
    `[relay_hex, bin(16) ch|nil]`.
  - `RFedClient` gains `registerNotify`/`unregisterNotify`/`clearNotify`.
  - Wake dispatch (`_dispatchNotify`) sends a msgpack Map `{receiver, sender?,
    channel?}` (destination hashes only — no message content) to the relay's
    `rfed.notify` destination; failures are logged and swallowed (the blob is
    still pulled later). `NotifyRegistry` is per-node and never synced.
  - `_verifySignedChannel` was refactored into a shared `_verifySignedPayload`.
- **core**: **rfed store serialization seam**: `BlobStore`, `SubscriptionTable`,
  `DeferredQueue`, and `NotifyRegistry` gained `exportRecords()` /
  `importRecords()` so a runner (e.g. `@reticulum/node`'s `loadRFedStores` /
  `saveRFedStores`) can persist them across restarts. `RFedNode` accepts an
  injected `stores` option to adopt pre-loaded stores.
- **node**: **IFAC (Interface Authentication Code) wiring** (work doc #28): the
  node-side interfaces gain `networkName`/`passphrase`/`ifacSize` options and
  seal/verify packets at the serialize/deserialize chokepoints via the shared
  `Interface._sealRaw`/`_openRaw` helpers. Spawned sub-interfaces (TCP server,
  AutoInterface peers, HTTP server peers) propagate the IFAC config to their
  children. See `@reticulum/core` for the IFAC primitives.
- **node**: **UDP interface** (`src/interfaces/udp.js`, `UDPInterface`, work doc #26): the
  IPv4 broadcast-bus transport porting the Python reference
  `RNS/Interfaces/UDPInterface.py`. A single interface binds a UDP socket to
  receive (`listenIp`/`listenPort`) and sends raw datagrams — one RNS packet
  each, no KISS/HDLC framing — to a forward destination (`forwardIp`/
  `forwardPort`), typically a subnet broadcast address. `port` is shorthand for
  both ports; `device` (e.g. `eth0`) resolves the IPv4 broadcast address for
  both halves. Receive-only and forward-only modes are valid (a receive-only
  instance has a `null` `writable`, so the transport simply won't transmit out
  of it). Registered in the interface registry as `udp`; re-exported from the
  package index.
  - `src/utils/netinfo.js` gains `getAddressForInterface`/
    `getBroadcastForInterface` (mirroring the Python `get_address_for_if`/
    `get_broadcast_for_if`): Node's `os.networkInterfaces()` does not report
    the broadcast address, so it is computed as `(addr & netmask) | ~netmask`
    via the exported `computeIPv4Broadcast`.
- **node**: **Dual-mode rfed/LXMF CLI runner** (work doc #27): `rfed.js` now runs an
  rfed node and/or an LXMF propagation node (`--lxmf-propagation`, `--no-rfed`)
  sharing one Reticulum instance + identity + interface. Per-role limit/TTL
  flags (`--storage-limit-mb`, `--blob-ttl-days`, `--deferred-ttl-days`,
  `--lxmf-message-ttl-days`) + LXMF options (`--lxmf-stamp-cost`,
  `--lxmf-peering-cost`, `--propagation-peer`, `--autopeer`,
  `--autopeer-max-cost`).
- **node**: **LXMF message-store filesystem persistence**: `loadLXMFStore(dir)` /
  `saveLXMFStore(dir, store)` (`storage/lxmf.js`) persist the propagation-node
  message store as `propagation_messages.rmp` (msgpack), mirroring the rfed
  FS adapter.
- **node**: **rfed CLI: backup failover scheduling** (work doc #25, Phase 6). The
  runner now schedules `tickBackupDelivery()` every 30s (push own subs to the
  backup, prune stale, fail over for offline owners, chain re-push) and exposes
  `--primary-node`, `--secondary-node` (repeatable), `--owner-offline-secs`,
  `--trusted-backup-peer` (repeatable), and `--backup-interval`.
- **node**: **rfed filesystem persistence + CLI runner** (work doc #25).
  - `loadRFedStores(dir)` / `saveRFedStores(dir, stores)` (`storage/rfed.js`)
    persist the four rfed in-memory stores to disk: blobs as
    `blobs/<ch_hex>/<id_hex>.bin` (mtime preserves `received` for TTL) and
    the subscription/deferred/notify tables as `subscriptions.rmp`,
    `deferred_delivery.rmp`, `notify_registrations.rmp` (msgpack via
    `@reticulum/core`'s `MsgPack`). Missing files/dirs yield fresh stores.
  - `rfed` CLI (`src/cli/rfed.js`, exposed as the `rfed` bin): boots a
    `Reticulum` instance + mesh interface (`--interface shared|auto|tcp`),
    loads/creates the node identity, hydrates stores from disk, runs an
    `RFedNode`, and schedules hourly maintenance+persistence plus optional
    static-peer sync (`--sync-peer`, repeatable). Default stamp cost 16
    (flex 3), matching the Rust `TierPolicy::default`. SIGINT/SIGTERM flush
    stores and exit.
- **websocket-server-node**: Optional TLS termination (`ssl: true` with `certFile`/`keyFile`), mirroring
  the Python reference `WebSocketServerInterface` `ssl`/`certfile`/`keyfile`
  config keys. When enabled the server wraps a Node.js `https.Server` (with the
  PEM certificate chain and private key) and hands it to `ws`, so clients
  connect over `wss://`. Needed for browser apps running in a secure context
  (HTTPS), which cannot open `ws://`. Constructor validation matches the Python
  reference: SSL requires both `certFile` and `keyFile`, and providing either
  without `ssl` is rejected. Verified interoperable in both directions with the
  Python reference over `wss://`.
### Changed
- **core**: **rfed + LXMF are no longer re-exported from the package root** (work
  doc #25). They're sizable, server-leaning modules, and ESM eagerly
  evaluates the whole static import graph — so re-exporting them bloated
  `import { Reticulum } from "@reticulum/core"` for browsers (the same reason
  the Node-only interfaces aren't re-exported). Each module now has a barrel
  index — import it by subpath:
  `import { RFedNode } from "@reticulum/core/src/rfed/index.js"`,
  `import { LXMessage, LXMRouter } from "@reticulum/core/src/lxmf/index.js"`.
  (For the leanest graph, import a single symbol from its module file, e.g.
  `.../rfed/node.js` — the barrel pulls in the whole module.)
  Removed from the root: `LXMessage`, `LXMRouter`, `LXStamper`,
  `LXMFConstants`, and all rfed symbols (`RFedNode`, `RFedClient`, `BlobStore`,
  `SubscriptionTable`, `DeferredQueue`, `NotifyRegistry`, the sync/stamp/
  channel/blob helpers, `RFedConstants`). `MsgPack`, `Destination`, `Identity`,
  `Reticulum`, the encoding helpers, etc. remain on the root.
- **core**: **rfed stamp workblock is now a single, documented switch point**
  (`rfed/stamp.js`, work doc #25). The workblock computation is isolated in one
  `computeWorkblock` function gated by `USE_RUST_STUB_WORKBLOCK`. The current
  (`true`) branch mirrors the deployed `reticulum-rust` `LXStamper` stub
  (iterated SHA-256) so rfed interoperates with live nodes today; the `false`
  branch calls the SPEC-correct, Python-LXMF-compatible memory-hard
  `lxmf/stamper.js#stampWorkblock(id, 16)` (already imported). Once
  https://github.com/jrl290/Reticulum-rust/pull/2 lands upstream, flipping the
  flag is the entire change. A regression test asserts the SPEC-correct
  workblock is wired, callable at rfed's 16 rounds, and distinct from the stub
  so the alternate path cannot silently bit-rot.
### Fixed
- **core**: **Path-table cull now uses last-used time, not a frozen ingestion expiry**
  (work doc #29 follow-up). `RoutingTable.getRoute` previously culled a route
  when `Date.now() >= route.expires`, where `expires` was set once at announce
  ingestion (`now + PATHFINDER_E`) and never refreshed — so a path in active
  use was dropped a week after its announce was first heard, breaking
  mid-handshake link establishment (a false "Expired route" log, then a
  default-interface broadcast fallback and a collapsed bitrate-adaptive
  timeout). This mirrors the Python reference, which culls on
  `IDX_PT_TIMESTAMP + DESTINATION_TIMEOUT` where `IDX_PT_TIMESTAMP` is
  refreshed to `time.time()` on every outbound send (Transport.py ~l.1162,
  1182, 1694). The frozen `expires` (Python `IDX_PT_EXPIRES`) is retained for
  its real purpose: the longer-hop replacement decision in `addOrUpdateRoute`.
  `addOrUpdateRoute` now accepts an optional `entry.timestamp` (default `now`),
  which the persistor restores on hydration so cull-on-last-used survives
  restarts (the refreshed `timestamp` is re-persisted on each debounced flush).
- **core**: **Persisted paths re-associate their live interface after a restart**.
  Routes hydrated from storage previously kept `interface: null` until a fresh
  announce arrived, which forced egress onto the default interface and left
  bitrate-adaptive timeouts (`firstHopTimeout`) blind to the real medium — a
  problem on multi-interface nodes (e.g. TCP + RNode). The learning
  interface's `name` is now persisted (`PersistableRoute.interfaceName`) and
  `RoutingTable.getRoute` lazily resolves it back to the live `Interface` via a
  resolver `TransportCore` wires up in its constructor. `encodeRoute`/
  `decodeRoute` round-trip the new field; older persisted entries (without it)
  load as before and simply fall back to the default interface.
- **core**: **DIRECT delivery now discovers a path before initiating the link**
  (Python `LXMRouter` parity). `LXMRouter._establishDirectLink` previously
  called `Link.initiate` unconditionally: with no known path the LINKREQUEST was
  broadcast (HEADER_1), which a multi-hop peer never receives, so the handshake
  always timed out and delivery fell back to opportunistic (which, for the same
  reason, also can't reach a multi-hop peer). It now mirrors Python's
  `has_path ? establish : request_path + PATH_REQUEST_WAIT`: when no path is
  known it issues a path request and waits up to `PATH_REQUEST_WAIT_MS` (7 s)
  for the path-response announce before initiating — recovering a stale/expired
  path right after a restart. Added `LXMRouter._requestAndAwaitPath`; guarded
  so mock/test transports without the path-discovery API are unaffected.

## [0.5.3] - 2026-08-02
### Added
- **core**: **rfed (Reticulum Federation) Phase 1** — the channel client (work doc #25):
  - `RFedClient` speaks the modern split rfed destinations (`rfed.channel.` +
    `rfed.delivery`) over Reticulum transport: `subscribe` (signed
    `[channel_hash, pubkey, sig]` payload, caches the advertised stamp cost),
    `unsubscribe`, `publish` (fire-and-forget DATA SEND, wrapped via the
    Phase-0 codec with the cached stamp cost), `pull` (`/rfed/pull` paging),
    and `listen` (inbound `rfed.delivery` fanout receive → unwrap). Exposed
    at the package entry point. The full subscribe → publish → live-fanout
    → pull → unsubscribe round-trip is covered by a loopback mesh test.
- **core**: **rfed (Reticulum Federation) Phase 0** — pure-JS, wire-compatible channel
  messaging primitives (work doc #25, protocol version 1):
  - `deriveChannel(name)` derives the deterministic channel `Identity` and
    16-byte channel hash from a plain-text name (`seed = SHA-256(name)`, both
    private keys = the seed), verified byte-for-byte against the Python
    `RFed/utilities/channel_hash.py` reference vectors.
  - `deliveryHashFor(identity)` computes the `lxmf.delivery` destination hash
    (the LXMF `source_hash`/`destination_hash` channels address), distinct from
    the bare identity hash — the classic rfed correctness invariant.
  - `wrapChannelMessage` / `unwrapChannelMessage` implement the RTID prelude
    codec: a propagation-style LXMF message wrapped in a 4-byte `"RTID"` magic
    + 64-byte sender public key, EC-encrypted to the channel identity. A ~5-byte
    body yields `inner_blob = 256` / `rfed_payload = 304`, matching the
    `RFed/SPEC.md` canonical wire-format reference exactly.
  - `generateChannelStamp` / `validateChannelStamp` implement the rfed PoW
    stamp contract bound to `channel_hash ‖ inner_blob` with the
    rfed-specific `STAMP_EXPAND_ROUNDS = 16` (distinct from LXMF PN's 1000).
  - `parseSendPayload` / `parseFanoutPayload` split the stamped SEND and
    stamp-free fanout wire forms.
  Exposed under the `@reticulum/core` entry point; full unit suite under
  `packages/core/test/rfed/*`.
- **core**: `examples/rfed_client.js` — a small rfed channel client example that
  connects to the local Reticulum instance, discovers a rfed node by its
  `rfed.node` hash, subscribes to a channel, listens for live fanout, and
  optionally publishes. Demonstrates the multi-hop path-request flow and the
  deferred-blob pull. Verified end-to-end against a live `reticulum-rust`
  rfed node.
### Changed
- **core**: **rfed channel stamp now mirrors the deployed `reticulum-rust` `LXStamper`**
  (`rfed/stamp.js`, work doc #25). The rfed SPEC defers the workblock to
  `LXStamper::stamp_workblock`, expecting Python LXMF's memory-hard HKDF
  expansion. The current `reticulum-rust` `LXStamper` is instead an
  incompatible stub (iterated SHA-256, 32 bytes) whose stamps do not
  cross-validate with Python LXMF; live rfed nodes therefore rejected
  Python-valid rfed SEND stamps (`[channel] SEND rejected: stamp does not
  meet required cost`). `generateChannelStamp`/`validateChannelStamp` now use
  the reticulum-rust workblock + sequential-nonce search so reticulum-js
  interoperates with live nodes today. A corrective patch for
  `Reticulum-rust/src/lxstamper.rs` (real HKDF workblock + multi-byte msgpack
  counter, with a Python-vector regression test) accompanies this change; once
  it lands upstream, this module should revert to the `lxmf/stamper.js` workblock.
  End-to-end subscribe → publish → live-fanout → verified-receive against a
  live rfed node is confirmed.
### Fixed
- **core**: Added `./src/interfaces/rnode.js` and `./src/webrtc/signaling.js` to the
  JSR `exports` map. `@reticulum/node`'s `rnode-serial` interface and
  `@reticulum/webrtc-node` both deep-import these modules, but they were never
  declared as JSR entrypoints, so JSR's module-graph build aborted publishing
  `@reticulum/node` (and, by aborting the CI job, `webrtc-node` and
  `websocket-server-node`) with `Module not found .../@reticulum/core/src/
  interfaces/rnode.js`. npm was unaffected (its `package.json` has no `exports`
  restriction); this is a JSR-only fix.
- **core**: **lxmf stamp workblock counter is now multi-byte msgpack at `n >= 128`**
  (`lxmf/stamper.js`). The per-round salt input is `material ‖ msgpack(n)`;
  `umsgpack.packb` encodes `128..255` as uint8 (`0xcc nn`) and `256+` as
  uint16/32/64, but the workblock loop packed `n` as a single byte. The
  produced workblock therefore diverged from Python LXMF for round counts >
  128 — i.e. LXMF propagation-node stamps (1000 rounds) and message stamps
  (3000 rounds) would have been rejected by a Python/LXMF recipient. rfed's
  16-round stamps were unaffected (n < 128). Verified byte-identical to Python
  `LXStamper.stamp_workblock` at 300 rounds; the high-round vector is now
  pinned by a regression test.

## [0.5.2] - 2026-08-01
### Fixed
- **core**: Replaced the `{@link import("@reticulum/node").RNodeSerialInterface}` link in
  `RNodeInterface`'s class doc with plain prose. JSR's dependency analyzer
  treats any `import("@reticulum/node")` form (introduced in 0.5.1 to dodge a
  `relative-package-import` error) as a real dependency, which created a
  circular `core → node → core` graph and aborted publishing with
  `unresolvable 'jsr:' dependency: '@reticulum/node@^0.5.1'`. The package name
  is now referenced as plain code text so no import specifier is emitted.

## [0.5.1] - 2026-08-01
### Changed
- **core**: Added BigInt support in MsgPack
### Fixed
- **core**: Restarting or stopping `Destination.startAnnouncing` no longer emits a
  "straggler" announce. Previously, a periodic tick that fired just before a
  restart/stop could still broadcast after the cadence was replaced (the
  announce is async, with `await`s for `getPublicKey`/`sign` between the tick
  and the broadcast), which made the restart-burst test flaky (`3 !== 2`) and
  violated the documented "no extra immediate announce" contract. A monotonic
  generation token is now bumped on every (re)start/stop; `_emitAnnounce`
  stamps each periodic fire with the token active when it ticked and aborts
  right before broadcasting if the cadence has since changed. Direct
  `announce()` / `announcePathResponse()` calls are unaffected (always emit).
- **core**: Replaced the cross-package relative `{@link import("../../../node/…")}`
  reference in `RNodeInterface`'s class doc with the bare specifier
  `import("@reticulum/node")`, fixing the JSR
  `relative-package-import` release error.
- **core**: The reconnect backoff timer in `Interface._sleepInterruptible` no longer
  calls `timer.unref()`. An interface that is actively reconnecting keeps the
  event loop alive (it is doing real work), and the previous `unref()` made
  Deno's test runner report the reconnect-loop tests as
  "Promise resolution is still pending but the event loop has already
  resolved". `disconnect()` still aborts the in-flight backoff immediately.

## [0.5.0] - 2026-07-31
### Added
- **core**: RNode ID callsign beacon, hard reset, and display read (work doc #6): the
  remaining transport-agnostic protocol pieces of `RNodeInterface`, ported from
  the Python reference.
  - **ID beacon** — `idInterval`/`idCallsign` options (string or bytes; max 32
    encoded bytes) make the interface transmit its callsign as a raw KISS
    `CMD_DATA` frame `idInterval` seconds after its first outbound packet, then
    again after each subsequent first transmission in a quiet window. The beacon
    honours flow control (queues behind `CMD_READY`) exactly like an ordinary
    packet, and transmitting it clears the first-TX timestamp so it re-arms only
    on the next real packet (Python `first_tx`/`should_id`).
  - **`hardReset()`** — sends `CMD_RESET 0xF8` and waits 2.25 s for the radio to
    reboot (Python `hard_reset`).
  - **`readDisplay()` / `startDisplayUpdates()` / `stopDisplayUpdates()`** — the
    1024-byte on-device display snapshot via `CMD_DISP_READ` (Python
    `read_display`), distinct from the 512-byte host-writable framebuffer
    (`CMD_FB_READ`). Populates `rDisp`/`rDispLatency`; no-op on headless devices.
  New constants `DISPLAY_READ_SIZE`, `DISPLAY_READ_INTERVAL`, `CALLSIGN_MAX_LEN`
  join the exported `KISS` table and the `RNodeInterface` statics.
- **core**: Periodic re-announce scheduler (PROTOCOL-SPEC.md §7.5 / §9.7 —
  "non-optional": without it transit relays evict the path within minutes and
  peers can no longer reach you). `Destination.startAnnouncing({ intervalMs })`
  / `stopAnnouncing()` drive a `setInterval` loop that re-announces on a fixed
  cadence — the Python reference has no application-destination default, so the
  default is 30 min (matching Sideband and the manual's desktop recommendation).
  The first announce fires immediately so the destination is reachable right
  away; the cadence is clamped to a 60 s floor (sub-minute intervals trigger
  ingress rate limiting and burn ratchet-ring slots, §9.7); a failed fire is
  logged and does not stop the loop; re-calling `startAnnouncing` updates the
  interval without an extra immediate burst. `LXMRouter.startAnnouncing(name,
  { stampCost, intervalMs })` / `stopAnnouncing()` wrap it for the
  `lxmf.delivery` destination, replacing the one-shot `announce()` for the
  common "announce and keep announcing" case.
- **core**: Interface statistics for observability/UIs. The base `Interface` now carries
  the Python reference's cumulative byte counters (`rxb`/`txb`, counted as the
  on-the-wire RNS packet length, matching `self.rxb`/`self.txb`) and a
  `created` epoch timestamp, plus a `getStats()` snapshot returning
  `{ name, online, bitrate, rxb, txb, created }`. Apps derive a transfer rate
  by sampling `rxb`/`txb` over time. Counting is wired into every interface's
  single TX/RX chokepoint (`_recordOutbound` / `_dispatchPacket` helpers), so
  it covers both transport-routed and direct `send()` traffic. RNode keeps its
  own IFAC-aware counting.
- **core**: RNode radio telemetry is now fully parsed and exposed. `CMD_STAT_CHTM`
  previously discarded bytes 0–7 and only kept signal readings; it now also
  populates `rAirtimeShort`/`rAirtimeLong` (transmit airtime, %) and
  `rChannelLoadShort`/`rChannelLoadLong` (channel utilization, %) — the
  channel-utilization figure apps want to show. `CMD_STAT_PHYPRM` now
  populates the pre-amble and CSMA timing fields (`rPreambleSymbols`,
  `rPreambleTimeMs`, `rCsmaSlotTimeMs`, `rCsmaDifsMs`), the new
  `CMD_STAT_CSMA` handler populates the contention window
  (`rCsmaCwBand`/`rCsmaCwMin`/`rCsmaCwMax`), and the echoed
  `CMD_ST_ALOCK`/`CMD_LT_ALOCK` limits are stored as `rStAlock`/`rLtAlock`.
  `RNodeInterface.getStats()` extends the base snapshot with all of this plus
  signal quality (RSSI/SNR/Q), battery and temperature.
- **core**: RNode (LoRa radio) interface — transport-agnostic base (work doc #6): a port
  of the Python `RNS.Interfaces.RNodeInterface` KISS/RNode protocol.
  `src/interfaces/rnode.js` (`RNodeInterface`) owns the full protocol — the
  byte-oriented read-loop state machine, the detect → configure → validate
  handshake, flow control (`CMD_READY` gating), radio statistics, firmware
  validation, and on-air bitrate computation. The only transport hook is
  `_openTransport() → { readable, write, close }`, which a backend subclass
  overrides (now async, to accommodate Web Serial's `port.open()`). The full
  KISS command table is exported as a frozen `KISS` object. The Node.js serial
  backend lives in [`@reticulum/node`](../node).
- **core**: RNode Web Serial backend (`src/interfaces/rnode-webserial.js`,
  `RNodeWebSerialInterface`): the browser counterpart, over the Web Serial API
  (`navigator.serial`). `SerialPort` already exposes native Web Streams and
  handles termios internally, so this maps the transport directly (no
  `stty`/polling/carrier-detect workaround). Pass a `SerialPort` obtained from
  a user gesture via `options.serialPort`, or let `_openTransport()` call
  `requestPort()`. The serial-line flow-control open option is
  `serialFlowControl` (kept distinct from the base LoRa `flowControl` boolean).
- **core**: RNode framebuffer / display API on `RNodeInterface`, porting the Python
  `enable_external_framebuffer` / `disable_external_framebuffer` /
  `write_framebuffer` / `display_image` / `read_framebuffer`. The display is
  64×64 @ 1bpp; `writeFramebuffer(line, data)` writes one 8-byte line at a
  time, prefixed with the line index and KISS-escaped (the firmware does not
  accept a whole image in a single frame). `CMD_FB_EXT`/`CMD_FB_READ`/
  `CMD_FB_WRITE` and the `FB_*` geometry constants are exported on the `KISS`
  table and as `RNodeInterface` statics. On headless hardware (no display
  reported) the framebuffer methods are no-ops that log a warning.
- **core**: Owned ratchet private-key rings are now persisted across restarts (§7.4),
  fixing opportunistic-delivery decryption failures after a restart. A local
  `SINGLE` destination with ratchets enabled (`Destination.enableRatchets`,
  used by `LXMRouter` for `lxmf.delivery`) writes its private-key ring — signed
  by the destination's identity — to the `StorageAdapter` on every rotation and
  reloads it (signature-verified) on `enableRatchets`, so messages encrypted to
  a pre-restart ratchet still decrypt. The `StorageAdapter` contract gains a
  secret-slot pair `loadOwnedRatchets`/`saveOwnedRatchets` (backends MUST store
  owner-only, like `loadKey`/`saveKey`); `MemoryStorageAdapter` implements it
  in-memory. On a decrypt failure the owned ring is reloaded from storage and
  retried once (handles a concurrent process having rotated). The persisted
  layout mirrors `RNS.Destination._persist_ratchets`:
  `msgpack({ signature, ratchets: msgpack([[priv32, pub32], ...]) })`.
  `Destination.MAX_RATCHETS` is raised 128 → 512 to match the Python
  `RATCHET_COUNT`.
- **core**: Learned peer ratchets (`Destination.knownRatchets`, the *public* keys used
  to encrypt outbound) now retain only the single newest ratchet per
  destination with a 30-day expiry, matching `RNS.Identity` (`RATCHET_EXPIRY`,
  `_remember_ratchet`, `_clean_ratchets`). Previously every distinct ratchet
  heard was accumulated into an ever-growing, never-expiring ring (unbounded
  memory/disk growth, stale keys never dropped). A newer announce overwrites;
  re-announcing the same ratchet is a no-op (the receipt time is not
  refreshed); `Destination.recallRatchets` is replaced by `recallRatchet`
  (single value, drops expired entries on read); and the new
  `Destination.cleanKnownRatchets` drops expired entries and ratchets whose
  destination has been forgotten, run once on `Persistor.load`. The persisted
  ratchet record changes from a msgpack array to `{ratchet, received}`.
- **core**: `@reticulum/core` is now also tested on Deno
- **node**: Per-interface traffic counting for the Node.js interfaces. `TCPClientInterface`,
  `LocalClientInterface`, `HTTPClientInterface`, `HTTPServerExchangeClient` and
  the `AutoInterface` spawned peers now record cumulative `rxb`/`txb` byte
  counters (and expose `getStats()`) inherited from the base `Interface`, so
  apps can show transfer rates for any transport. See the `@reticulum/core`
  changelog for the base-class statistics API.
- **node**: RNode serial backend (`src/interfaces/rnode-serial.js`,
  `RNodeSerialInterface`, work doc #6): the Node.js serial transport for the
  `RNodeInterface` base (in [`@reticulum/core`](../core)). Zero-dependency: it
  opens the device non-blocking (`O_NONBLOCK` — a blocking `open()` wedges in
  uninterruptible sleep waiting for carrier detect on real RNode hardware),
  configures termios via an inherited-fd `stty` (so `stty` never re-opens the
  device, avoiding both the carrier wait and the macOS `-f`/Linux `-F` flag
  split), and drives the fd with `readSync`/`writeSync` — one `readSync` per
  event-loop tick (treating `EAGAIN` as no data) so a continuously-trickling
  radio can't starve the loop. Registered in the interface registry as
  `rnode-serial`; re-exported from the package index (also as `RNodeInterface`).
  Validated live against an ESP32 RNode (firmware 1.86).
- **node**: `FileStorageAdapter` implements the new secret-slot pair
  `loadOwnedRatchets`/`saveOwnedRatchets` for a local destination's owned
  ratchet private-key ring, written at `<dir>/owned_ratchets/<hash>.key`. Like
  `identity.key`, the file is mode `0o600` and its directory `0o700`, so the
  secret key material is owner-only regardless of the process umask.
- **node**: `@reticulum/node` is now also tested on Deno

## [0.4.5] - 2026-07-27

## [0.4.4] - 2026-07-24
### Fixed
- **core**: Added handling for `0xcf` in MsgPack as Columba uses it for NomadNet requests

## [0.4.3] - 2026-07-24
### Fixed
- **core**: JSR package score: satisfy the "no slow types" and "every entrypoint has a
  module doc" scoring criteria. JSR's fast type-check does not auto-resolve a
  sibling `.d.ts` for a JavaScript entrypoint, so each of the 12 entrypoints
  now carries a `/* @ts-self-types="…types/…d.ts" */` directive pointing at
  its generated declaration, and `types/` is shipped to JSR (`jsr.json`
  `publish.include`; the declarations stay git-ignored build artifacts,
  un-ignored only at publish time (in CI, or locally via `scripts/jsr-dryrun.sh`)
  because `deno publish` honors `.gitignore`). Six entrypoints additionally had
  their module doc placed after the imports (or were missing one) and so were
  not recognized — these are now leading the file.
- **node**: JSR package score: satisfy the "no slow types" scoring criterion. JSR's fast
  type-check does not auto-resolve a sibling `.d.ts` for a JavaScript
  entrypoint, so the entrypoint now carries a
  `/* @ts-self-types="…types/…d.ts" */` directive pointing at its generated
  declaration, and `types/` is shipped to JSR.
- **webrtc-node**: JSR package score: satisfy the "no slow types" scoring criterion. JSR's fast
  type-check does not auto-resolve a sibling `.d.ts` for a JavaScript
  entrypoint, so the entrypoint now carries a
  `/* @ts-self-types="…types/…d.ts" */` directive pointing at its generated
  declaration, and `types/` is shipped to JSR.
- **websocket-server-node**: JSR package score: satisfy the "no slow types" scoring criterion. JSR's fast
  type-check does not auto-resolve a sibling `.d.ts` for a JavaScript
  entrypoint, so the entrypoint now carries a
  `/* @ts-self-types="…types/…d.ts" */` directive pointing at its generated
  declaration, and `types/` is shipped to JSR.

## [0.4.2] - 2026-07-24
### Fixed
- **core**: LXMF `LXMRouter.send()` now reaches mobile clients (Columba, Sideband on
  mobile). When no link was supplied it delivered a single **opportunistic**
  packet, but mobile LXMF clients listen for replies over a **DIRECT** link —
  so a bot responding to an opportunistic/propagation-delivered message (where
  the inbound `link` is `null`) sent its reply to a channel the client never
  read, and the message silently disappeared. `send()` now matches the Python
  reference's default delivery method (`LXMRouter.process_outbound`, which is
  `LXMessage.DIRECT`): it establishes a DIRECT link to the recipient and sends
  the body over it (with the once-per-link `LINKIDENTIFY` the responder
  requires before it will accept application DATA), falling back to a single
  opportunistic packet only when no link can be established (peer unreachable
  or identity unknown). `Link.initiate` does implicit path discovery, so this
  reaches a client the same way an explicit `createLink()` does. The established
  link is cached per recipient hash (`directLinks`) and reused across sends.
  No echo-bot code change is needed — `send(reply, identity, link)` now does
  the right thing when `link` is `null`.
- **core**: Outbound DIRECT links now **receive replies** (the backchannel). The router
  only wired up the `data`/`resource` inbound listeners on *accepted* (inbound)
  links, never on links it initiated — so a reply arriving on an outbound
  delivery link was dropped. Mirrors Python, which calls
  `delivery_link_established` on outbound direct links as well as inbound ones.
  The listeners are factored into `_attachLinkMessageListeners(link)`, shared by
  both paths. New round-trip test `test/lxmf/echo_direct_repro.test.js`.

## [0.4.1] - 2026-07-23
### Fixed
- **core**: Persist identity learned via `LINKIDENTIFY` (work doc #16): the LXMF router's
  link `identify` handler now calls
  `rns.persistor.markContacted(peerDeliveryDest.destinationHash)` after
  `Destination.recall(...)`, so a peer that authenticated itself over a link is
  remembered across a restart. Previously the identity was held in memory only,
  so after a restart `recall(message.sourceHash)` returned null — message
  signatures couldn't be verified and the sender couldn't be identified. Uses
  the same debounced "communicated-with" signal as the transport layer's
  routable-send path.

## [0.4.0] - 2026-07-23
### Changed (breaking)
- **core**: Scoped rename + JSR distribution (work doc #24): the package is renamed
  `reticulum-js` → **`@reticulum/core`** and moved to `packages/core/`. Update
  imports `"reticulum-js"` → `"@reticulum/core"` (and deep imports
  `"reticulum-js/src/..."` → `"@reticulum/core/src/..."`). The legacy
  `reticulum-js` npm package is deprecated in favour of `@reticulum/core`.
- **core**: `LogLevel` (`src/utils/log.js`) is realigned with the Python reference
  `RNS.LOG_*` enum (`RNS/__init__.py:65-74`): names, ordering and numeric
  values now match Python exactly. Work doc #21.
  - New scheme: `NONE=-1`, `CRITICAL=0`, `ERROR=1`, `WARNING=2`, `NOTICE=3`,
    `INFO=4`, `VERBOSE=5`, `DEBUG=6`, `PATHING=7`, `EXTREME=8`. (Previously
    `NONE=0…EXTREME=6`, offset by one and gappy.)
  - `VERBOSE` and `DEBUG` were previously **inverted** relative to Python
    (`DEBUG` used to be *less* verbose than `VERBOSE`); they now match, with
    `VERBOSE` (5) < `DEBUG` (6). Code that compared levels by raw value rather
    than by name needs review.
  - `LogLevel.LOG` → `LogLevel.NOTICE` and `LogLevel.WARN` →
    `LogLevel.WARNING`, renamed at all call sites (no aliases). Neither name
    exists in Python. New levels `CRITICAL`, `NOTICE`, `INFO`, `PATHING` added
    to mirror Python.
  - The default threshold is now `NOTICE` (Python's `LOG_NOTICE`) rather than
    the old `LOG`. Same numeric position (3), so default *verbosity* is
    unchanged: `ERROR`/`WARNING`/`NOTICE` show, `INFO` and above stay hidden.
  - `log()`'s default message level stays `DEBUG` (now value 6), so the ~140
    bare `log("Mod", msg)` call sites remain hidden unless the operator raises
    the threshold to `DEBUG`.
- **core**: Monorepo split (work doc #22): the Node.js-only interfaces —
  `TCPClientInterface`/`TCPServerInterface` (`tcp`), `AutoInterface`
  (`auto`), `LocalClientInterface` (`local-client`),
  `HttpPostServerInterface` (`http-server`) — and the interface registry
  (`listInterfaces`/`getInterface`/`getSchema`/`registerInterface`) moved to
  the new [`@reticulum/node`](../node) companion package.
  Import them from `@reticulum/node` instead of
  `@reticulum/core/src/interfaces/...`. The core package is now browser-safe
  (zero `node:` imports). The `WebSocketServerInterface` stub was removed
  from `src/interfaces/websocket.js` (it is inherently Node-only); the real
  server lives in
  [`@reticulum/websocket-server-node`](../websocket-server-node).
  (`WebSocketClientInterface` stays in core.)
### Added
- **core**: JSR publishing (work doc #24): a `jsr.json` makes the browser-safe core
  natively consumable from Deno and the browser via [JSR](https://jsr.io)
  (`@reticulum/core`); CI mirrors each tagged release to JSR using GitHub OIDC.
  Companions remain npm-only.
- **core**: Selective persistence layer (work doc #16): learned peers, ratchet rings
  and path entries now survive a restart when a `StorageAdapter` is supplied
  to `Reticulum({ storageAdapter })`. The contract is backend-agnostic and the
  core stays zero-dependency / browser-safe; the Node.js reference
  `FileStorageAdapter` ships in
  [`@reticulum/node`](../node).
  - New `src/storage/` module: the `StorageAdapter` typedef (async KV —
    `loadKey`/`saveKey` for the identity blob; namespaced `get`/`set`/`delete`/
    `keys` for everything else, the same shape `InterfaceDiscovery` already
    feature-detected), `StorageNamespace` (`identities`/`ratchets`/`paths`),
    and `MemoryStorageAdapter` (reference in-memory backend).
  - `Persistor` (`src/storage/persistor.js`) owns the *policy*: only
    destinations we **communicate with** (`markContacted`, called by
    `TransportCore.sendPacket` on outbound routable sends and by
    `LXMRouter._processIncomingMessage` for validated inbound senders) **or
    explicitly favorite** (`rns.persistor.store(hash, { announce })`) are
    persisted. Values are msgpack; the `known_destinations` tuple
    (`[time, packet_hash, public_key, app_data, 0]`) matches Python
    (`RNS/Identity.py:107`) so a blob is interchangeable. Writes are debounced;
    `store()` and `rns.persistor.flush()` flush immediately — call the latter
    on graceful shutdown. `load()` hydrates at startup
    (`rns.persistorLoadPromise`).
  - `Reticulum` constructs the `Persistor` from `storageAdapter` and hands it
    to `this.transport.persistor`; `config.storageAdapter` is now typed as
    `StorageAdapter`. `TransportCore.sendPacket` falls back to the default
    interface for hydrated path entries (which carry no live `interface` ref)
    instead of throwing.
  - New public exports: `Persistor`, `MemoryStorageAdapter`,
    `StorageNamespace`. Tests in `test/storage/` (storage contract, Persistor
    policy + round-trips, and the `Reticulum`/`TransportCore` wiring).
- **core**: Inbound packet-hash dedup (`TransportCore.packetHashlist`, work doc #16
  stretch): a non-announce packet whose hash has already been seen is now
  dropped, porting Python's `Transport.packet_filter` / `packet_hashlist`. A
  two-set ring (`packetHashlist` + `packetHashlistPrev`) rotates once it exceeds
  `hashlistMaxsize/2` (default `50000` — leaf-appropriate vs Python's
  transport-node `1e6`). Contexts that legitimately recur or carry their own
  sequencing bypass it (`KEEPALIVE`, `RESOURCE`, `RESOURCE_REQ`,
  `RESOURCE_PRF`, `CACHE_REQUEST`, `CHANNEL`); announces are exempt (their
  replay protection is the RoutingTable `random_blob` check). Fixes duplicate
  delivery from identical retransmissions. In-memory only for now (persisting
  the ring has marginal value across a restart). Tests in
  `test/transport/dedup.test.js`.
- **core**: `Reticulum.stop()`: graceful shutdown — stops interface discovery,
  disconnects every attached interface (best-effort; a failing `disconnect()` is
  logged, not thrown), and flushes the persistence layer so the final debounced
  batch isn't lost. Idempotent. Links/channels are owned by the application and
  terminate when their interfaces close.
- **core**: Controllable log level: the threshold is no longer hard-coded (was a
  module-private `const` with a `// TODO: Read from env`). Work doc #21.
  - `RETICULUM_LOG_LEVEL` environment variable, read once at module load,
    accepts a level name (`"DEBUG"`) or a number (`6`). Read defensively via
    `globalThis.process.env` / `globalThis.Deno.env`, so the core stays
    dependency-free and browser-safe; browsers have no env and fall back to
    the default.
  - `Reticulum({ logLevel })` constructor option (`src/core/reticulum.js`)
    sets the threshold at construction, mirroring Python's `loglevel=`. Takes
    precedence over the env var; accepts a name or a number.
  - New public exports from the main entry (`src/index.js`):
    `LogLevel`, `setLogLevel(level)`, `getLogLevel()`,
    `parseLogLevel(value, fallback)` (clamps numeric input to
    `[CRITICAL, EXTREME]` like Python; unknown names fall back), and the
    `LOG_LEVEL_ENV` constant (`"RETICULUM_LOG_LEVEL"`).
  - Precedence (highest first): `Reticulum({ logLevel })` →
    `RETICULUM_LOG_LEVEL` → default `NOTICE`. Smoketest in `test/utils/log.test.js`.
- **core**: `WebRTCInterface` (`src/interfaces/webrtc.js`): bridges an open WebRTC
  `RTCDataChannel` into RNS streams — the "transport upgrade" half of work
  doc #19. Once a signaling orchestrator has exchanged SDP over a Reticulum
  Link+Resource and opened a data channel, that channel is wrapped by this
  interface and registered with the transport as a high-bandwidth (~50 Mbit/s)
  direct peer link. Message-oriented like the WebSocket interface in raw
  framing: each binary message carries exactly one RNS packet, no HDLC
  byte-stuffing. Registered in the interface registry under `"webrtc"`.
  - Written against the duck-typed `RTCDataChannel` shape (`.send()`,
    `.binaryType`, `.readyState`, `message`/`open`/`close`/`error` events) so
    it runs in a browser and is exercisable in Node tests via a mock channel
    pair (Node has no native WebRTC). Not a reconnecting dialer — a channel
    close is terminal since re-establishing WebRTC requires re-running
    signaling.
  - Only the interface half lands in this change; the signaling orchestrator
    (custom-destination announce + Link + Resource SDP exchange, then
    `addInterface`) is a follow-up.
- **core**: WebRTC transport signaling orchestrator (`src/webrtc/signaling.js`,
  `WebRTCSignaling`): completes the WebRTC transport upgrade started by
  `WebRTCInterface`. Runs the two-stage lifecycle from work doc #19 — (1)
  discovery via a shared `"rns.webrtc"` SINGLE destination announcing a
  one-byte capability flag (`0x01`) as `app_data`, surfaced as `"peer"`
  events after name-hash aspect filtering; (2) SDP exchange over an encrypted
  Reticulum Link where the offer/answer travel as Reticulum Resources
  (auto-fragmented across the 500-byte MTU) inside a 1-byte-type framing
  envelope (`0x01` offer / `0x02` answer / `0x03` reserved for future trickle
  ICE) + UTF-8 SDP. Once the `RTCDataChannel` opens it is wrapped in a
  `WebRTCInterface` and registered with the transport; the signaling Link is
  then torn down. First cut is non-trickle (waits for
  `iceGatheringState === "complete"` and ships the full local description).
  - **Dependency-injection-first:** the `RTCPeerConnection` factory is injected
    (`createPeerConnection` option) and auto-detects the browser global when
    omitted, so the core stays browser-safe/WinterTC-pure and the full
    negotiation state machine is mock-testable in Node (Node has no native
    WebRTC; the `@reticulum/webrtc-node` companion package injects a runtime — see work doc #19
    update #3). `rtcConfig` passes through STUN/TURN.
  - `test/webrtc/signaling.js`: unit tests plus a true end-to-end case — two
    real `Reticulum` instances bridged by a loopback interface pair, a mock
    `RTCPeerConnection` pair injected via the seam, running the real link
    handshake + Resource transfer, with a packet round-tripping through the
    established channel.
  - Public exports added to `src/index.js` (`WebRTCSignaling` and the
    capability/SDP constants as `WEBRTC_*`).
  - Cross-language spec in `documents/WebRTC Transport.md` so Python/Node/other
    ports can interoperate (this transport has no Python reference; the JS
    implementation defines the wire format).
- **core**: Interface discovery (consumer/discoverer side): a leaf node can now
  **discover transports it can connect to** by listening for the
  `rnstransport.discovery.interface` announce aspect, instead of requiring a
  hardcoded host:port or a local shared instance. A port of the consumer half
  of the Python reference `RNS/Discovery.py` (`InterfaceAnnounceHandler` + the
  consumer subset of `InterfaceDiscovery`); the producer `InterfaceAnnouncer`
  and `BlackholeUpdater` remain a follow-up.
  - New module `src/transport/discovery.js` exporting:
    - `InterfaceDiscovery` (EventTarget) — subscribes to the existing transport
      `"announce"` event and **aspect-filters by the precomputed 10-byte
      `name_hash`** of `rnstransport.discovery.interface` (no new
      announce-handler registry), verifies the LXMF stamp, normalizes the
      record, and dispatches a `"discovered"` event with the parsed `info`
      (name, type, reachable_on, port, transport_id, hops, stamp value, geo)
      plus a generated `config_entry`. Surfaced via `rns.discovery`
      (`rns.discovery.startPromise` awaits readiness).
    - `parseDiscoveryAnnounce(appData, announcedIdentity, opts)` — splits
      `flags || payload`, decrypts when `FLAG_ENCRYPTED`, verifies the trailing
      32-byte LXMF stamp at `expand_rounds = 20` / `requiredValue` (default
      `16`, the value RNS 1.4.0 raised `DEFAULT_STAMP_VALUE` to; configurable
      per network), then unpacks and validates the msgpack `info` dict.
    - `listDiscoveredInterfaces({ onlyAvailable, onlyTransport })` with the
      stale/unknown/available status model and the 1/3/7-day pruning
      thresholds.
    - Optional `discoverySources` authorization (only accept discoveries from
      the listed network identities).
    - Producer primitives `generateDiscoveryStamp` / `buildDiscoveryAppData`
      exposed so callers/tests can mint valid announces.
    - `sanitizeName`, `isIpAddress`, `isHostname`, `buildConfigEntry` ported
      byte-for-byte from `RNS/Discovery.py`.
  - `Reticulum({ enableDiscovery: true })` constructs and auto-starts an
    `InterfaceDiscovery` on the instance's transport, mirroring Python's
    `discover_interfaces` config option. A no-op / `null` when the flag is off,
    so the core stays browser-safe.
  - Public exports for the discovery API added to `src/index.js`.
  - **Persistence** is forward-compatible with work doc #16: `InterfaceDiscovery`
    feature-detects the proposed KV storage interface and persists discovered
    interfaces (status, `last_heard`, `heard_count`) across restarts; when the
    adapter lacks it (or there is none), discoveries stay in memory.
  - **Surface-only v1** — no auto-connect; the `config_entry` is generated for a
    human operator to add the interface. Announce processing is serialized per
    instance (a promise chain mirroring Python's `discovery_lock`) so
    concurrent announces for the same interface can't lose `heard_count`
    increments.
  - Verified against the installed RNS reference (1.4.0): a fixture generated
    from real `InterfaceAnnounceHandler.received_announce` output is parsed
    byte-for-byte — `config_entry`, `discovery_hash`, `transport_id`,
    `network_id`, geo, and stamp value all match.
- **core**: Interface `bitrate`: every interface now declares a nominal physical
  bitrate (bits/s) as `iface.bitrate`, ported from `self.bitrate` on
  `RNS.Interfaces.Interface` in the Python reference. The base `Interface`
  default is `62500`; per-interface values match Python where one exists
  (TCP client/server `10000000`, `LocalClientInterface` `1000000000`,
  `AutoInterface`/`AutoInterfacePeer` `10000000`) and are set sensibly for
  the JS-specific interfaces (WebSocket `10000000`, HTTP POST
  client/server/peer `1000000`). Server interfaces that spawn client
  interfaces (`TCPServerInterface`, `AutoInterface`, `HttpPostServerInterface`)
  now copy their bitrate onto each spawned child, mirroring Python's
  `spawned_interface.bitrate = self.bitrate`.
  - The `bitrate` value is now put to use for interface ordering — see
    `TransportCore.prioritizeInterfaces()` below. Per-bitrate link timeouts,
    MTU derivation, and announce rate limiting remain a follow-up.
- **core**: Interface prioritization by bitrate (`TransportCore.prioritizeInterfaces()`,
  work doc #20 Phase 1): the interface set is now kept ordered
  highest-bitrate-first, a direct port of the Python reference's
  `Transport.prioritize_interfaces()`
  (`Transport.interfaces.sort(key=lambda i: i.bitrate, reverse=True)`,
  try/except-wrapped). Re-sorted eagerly on `addInterface`/`removeInterface`
  (JS has no per-interface jobs loop). Because routing is path-table driven
  (same as Python), the sort governs iteration order — `broadcast()` and any
  "first available" walk now visit higher-bitrate interfaces first — rather
  than changing which interface carries a given routed packet. Interfaces with
  a missing/non-numeric/zero bitrate sort last instead of throwing (Python's
  comparator would raise mid-sort and be swallowed by its try/except, leaving
  the list unsorted). `Reticulum.MINIMUM_BITRATE = 5` added for parity with
  `RNS.Reticulum.MINIMUM_BITRATE` (config-time validation only, as in Python —
  it does not skip interfaces in routing). Smoketested in
  `test/transport/prioritize.test.js`. The genuine per-bitrate behaviours
  (link timeouts `~1/bitrate`, announce rate limiting, MTU derivation) are
  Phase 2/3.
- **node**: New package, carved out of [`@reticulum/core`](../core) (work doc #22):
  the Node.js-only Reticulum interfaces and the interface registry, so the
  core can stay browser-safe. Hosts `TCPClientInterface`/`TCPServerInterface`
  (`tcp`), `AutoInterface` (`auto`), `LocalClientInterface` (`local-client`,
  including shared-instance endpoint discovery and `~/.reticulum/config`
  parsing), `HttpPostServerInterface` (`http-server`), and the registry
  (`listInterfaces`/`getInterface`/`getSchema`/`registerInterface`, which also
  aggregates the browser-safe interfaces from `@reticulum/core`). Depends on
  `@reticulum/core`.
- **node**: `FileStorageAdapter` (`src/storage/file.js`, work doc #16): the Node.js
  reference `StorageAdapter`, exported from the package index. Constructed with
  a client-chosen root folder — `new FileStorageAdapter(directory)` — under
  which it writes `<dir>/identity.key` and `<dir>/<namespace>/<key>.bin`. Uses
  `node:fs/promises` (non-blocking); reads return `null`/`[]` on missing
  records, `delete` is idempotent, and a guard rejects path-traversing keys /
  namespaces. `examples/*` now import it instead of each carrying an inline
  loadKey/saveKey-only copy.
- **webrtc-node**: New package (work doc #22): supplies the `createPeerConnection` factory
  backed by [werift](https://github.com/shinyoshiaki/werift) that the core's
  `WebRTCSignaling` ([`@reticulum/core`](../core)) expects via dependency
  injection, closing the WebRTC transport loop on Node (Node has no native
  `RTCPeerConnection`). Re-exports werift's `RTCPeerConnection`. Depends on
  `@reticulum/core` and `werift`.
- **websocket-server-node**: New package (work doc #22): real `WebSocketServerInterface` backed by
  [ws](https://github.com/websockets/ws), replacing the stub removed from the
  [`@reticulum/core`](../core) core. Listens for inbound WebSocket
  connections and spawns a `WebSocketClientInterface` (from `@reticulum/core`) per
  accepted connection, mirroring `TCPServerInterface`. Not registered in the
  [`@reticulum/node`](../node) registry, to avoid forcing a
  `ws` dependency there. Depends on `@reticulum/core` and `ws`.
