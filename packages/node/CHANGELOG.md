# Changelog

## [Unreleased]

## [0.11.0] - 2026-12-05
### Changed
- The rfed runner (`src/cli/rfed.js`) now drives the RFed v3 node (`@reticulum/rfed` 0.11, work doc #53): the three v3 stores (`itemStore`, `subscriptions`, `deferred`) persist through the rewritten `src/storage/rfed.js` (`items/<id_hex>.bin` + `items.meta.rmp` + the two `*.rmp` tables, stamps and arrival times preserved), the announce and its 6-hour cadence are the node's own, and the maintenance tick persists expiry counts. The v1-only levers are gone (`--sync-peer`/`--from-static-only`/`--sync-tick-interval` and the backup-failover flags `--primary-node`/`--secondary-node`/`--owner-offline-secs`/`--trusted-backup-peer`/`--backup-interval`, with the `/rfed/backup/push` protocol behind them), `--stamp-cost` now defaults to 0 (no stamp asked until the operator sets one, RFed §10 item 15), and `--announce-interval-min`/`--no-announce-at-start` are new. Node peer sync (§9) and the §11 transition are not wired into the runner yet.
### Fixed
- AutoInterface and its spawned peer interfaces now report their hardware MTU for link MTU discovery: the parent carries the Python reference's fixed `AutoInterface.HW_MTU` (1196, `FIXED_MTU = True`) and each `AutoInterfacePeer` inherits it, so a JS node initiates links over the local mesh proposing 1196 bytes instead of always falling back to the protocol MTU (500). The HTTP POST server likewise reports its enforced `maxPacketBytes` ceiling as the interface `hwMtu` (a no-op at the default 500, an upgrade when configured higher) and spawned peers inherit it, with the HTTP exchange client adopting the server-advertised `max_packet_bytes`. Together with the TCP, Local and Backbone interfaces (0.10.0) this covers every packages/node transport that reports a hardware MTU — matching the Python reference, where `UDPInterface` deliberately signals none.

## [0.10.2] - 2026-11-24

## [0.10.1] - 2026-11-24
### Changed
- The fast stamp engine supports the full RNS 1.6.0 generation surface: `nodeStamper.generateStamp` and `generateStampSync` accept the options-object form (`expandRounds`, `size`, `signal`) alongside the legacy positional `expandRounds`, mine against fractional 8.8 fixed-point costs on the TAB target grid (byte-identical targets at whole-number costs, so LXMF integer-bit callers are unaffected — fractional costs like `PR_VALUE` 15.8 previously threw a `RangeError`), and support arbitrary stamp sizes (14-byte `Identity.STAMPLENGTH` detached stamps for announces and path requests, not just 32-byte trials). The worker op receives the options object, so announce stamp mining at the rollout target 25.0 runs in the worker thread instead of blocking the host event loop for minutes. `signal` is honoured before dispatch and on the synchronous-fallback path; a search already dispatched to the worker cannot be interrupted (`AbortSignal` is not structured-clonable).

## [0.10.0] - 2026-11-24
### Added
- TCP and Local shared-instance interfaces opt into hardware-MTU autoconfiguration (`autoconfigureMtu` + `optimiseMtu()` from their nominal bitrate), matching the Python reference's `AUTOCONFIGURE_MTU = True` on the TCP and Local interfaces. The resulting `hwMtu` feeds link MTU discovery (see the `@reticulum/core` entries): a JS initiator now proposes the interface MTU — 16384 at the TCP default 10 Mbit/s, 524288 at the Local loopback 1 Gbit/s — instead of always proposing the protocol MTU (500).
### Security
- `TCPServerInterface` now drops spawned client interfaces from its set when their connection goes away (a terminal `closed` event on the adopted socket). Previously every accepted-then-disconnected connection leaked one dead interface object — with its socket reference, streams and IFAC state — into `spawnedInterfaces` for the lifetime of the server, unbounded over a server's uptime. The backbone and WebSocket servers already pruned on close; the plain TCP server now matches.
- `UDPInterface._onMessage` wraps the inbound-stream enqueue in a try/catch: a datagram racing `disconnect()`'s controller close across the IFAC-unseal await previously escaped as an unhandled rejection (the socket `message` handler has no caller-side catch), crashing the process under Node's default `--unhandled-rejections=throw`.
### Fixed
- The real-Python backbone interop test now works against the Python reference 1.6.1: upstream moved the backbone connect out of the client constructor into the framework's `final_init()` hook (so a directly-constructed interface no longer dials in `__init__`, and CI's unpinned `pip install rns` picking up 1.6.1 broke the test), and the 1.6.1 client emits a tunnel-synthesis packet right after connecting, which is no longer mistaken for the test's ping payload. The test now invokes `final_init()` only when the constructor did not connect (older references self-connect) and filters for the actual ping. Verified against both pip 1.5.7 and the vendored 1.6.1 — the JS backbone listener interoperates with 1.6.1 clients including the new early tunnel synthesis.

## [0.9.13] - 2026-10-18
### Changed
- The `rfed` CLI now defaults `--storage-limit-mb` to 500, matching Python lxmd's default `message_storage_limit` (500 MB). The LXMF message store and rfed blob store live in RAM; without a cap they grow with mesh traffic until the process is OOM-killed. Operators can raise, lower, or — with the argument — override it; an explicit value always wins.

## [0.9.12] - 2026-10-17

## [0.9.11] - 2026-10-17
### Fixed
- The HTTP POST server's idle-peer reaper now catches rejections from a peer's `disconnect()`. The reaper runs on an interval whose callback discards promises, so a failing disconnect (e.g. the inbound loop's promise rejecting) previously escaped as an unhandled rejection that crashed the process.

## [0.9.10] - 2026-10-17

## [0.9.9] - 2026-10-16
### Added
- Fast `node:crypto` stamp engine (work doc #45): `nodeStamper` replaces `@reticulum/core`'s WebCrypto default with an engine that builds workblocks via `hkdfSync` + `createHash` (~18× faster), validates stamps via `hash.copy()` + `update(stamp)` with bytewise comparison against the `2^(256-cost)` threshold (~30× faster per trial, no BigInt/hex round-trips), caches workblocks in an LRU keyed by material + expansion rounds, and runs workblock builds and stamp generation in a `node:worker_threads` worker (mirroring the Python reference's worker-process design) with transparent synchronous fallback when workers are unavailable. Install explicitly with `useNodeStamper()` (importing the package has no side effects); `stopNodeStamper()` releases the worker and cache.
- `LXMRouter` (via `@reticulum/lxmf`) and `RFedNode` (via `@reticulum/rfed`) accept a `stampEngine` option, so running an LXMF/rfed propagation node can install the fast engine at construction — covering both stamp generation for outbound LXMF and stamp validation on the propagation path.
- The `rfed` CLI runner now passes the fast stamp engine to the rfed node and the optional LXMF propagation node it boots.

## [0.9.8] - 2026-10-10

## [0.9.7] - 2026-10-05

## [0.9.6] - 2026-10-04

## [0.9.5] - 2026-10-04
### Changed
- Upstream compatibility sync with the Python reference RNS 1.5.1–1.5.6 (work doc #41): spawned client/peer interfaces (backbone, auto, HTTP exchange) now inherit the parent's `gravity` alongside bitrate and ingress settings, matching the reference's spawn-site property propagation — a configured gravity now applies to path tie-breaks learned via spawned interfaces.

## [0.9.4] - 2026-10-03

## [0.9.3] - 2026-10-03

## [0.9.2] - 2026-09-27

## [0.9.1] - 2026-09-27

## [0.9.0] - 2026-09-21
### Added
- **`BackboneInterface` / `BackboneClientInterface`** (work doc #34): the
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
- `Interface.optimiseMtu()` in `@reticulum/core`: the reference bitrate→MTU
  autoconfiguration table (opt-in via `Interface.autoconfigureMtu`),
  together with the `Interface.hwMtu` field (`HW_MTU`).

### Changed
- The `@reticulum/node` test suite now also runs under **Bun** (`npm run test:bun` in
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

## [0.8.2] - 2026-09-19

## [0.8.1] - 2026-09-19

## [0.8.0] - 2026-09-19

## [0.7.2] - 2026-09-10

## [0.7.1] - 2026-09-09
### Fixed
- **`LocalClientInterface` now sends shared-instance keepalive frames** (an empty HDLC frame every 5 s, mirroring the Python reference's `phy_keepalive` / `LocalClientInterface.send_keepalive`). A shared instance hosted on **Android** (rnsd under Termux, Sideband's daemon) treats every local client as a potentially-sleeping Android app: after `CLIENT_SLEEP_PAUSE_TIMEOUT` (12 s) without inbound traffic from the client, `LocalInterface.process_outgoing` under `pause_on_client_sleep` **silently drops every downstream packet** addressed to it — announces, path responses, link requests, and messages all vanish while the client looks perfectly connected. Python clients keep that window permanently refreshed with their 5-second `phy_keepalive` frames (enabled whenever the client itself runs on Android); the JS client had no application-level keepalive at all, so on an Android daemon a quiet JS client was starved of all mesh traffic. Verified with a real cross-implementation setup (Python rnsd 1.5.0 transport + TCP mesh peer + JS local client): before the fix the JS client received zero announces and its opportunistic DATA never arrived; with the 5 s keepalive it ingests every announce and its traffic is delivered and decrypted. The keepalive is on by default (harmless to non-Android daemons — the empty frame is shorter than a packet header and ignored by the HDLC unframer) and can be disabled with `keepaliveIntervalMs: 0`.

## [0.7.0] - 2026-09-06

## [0.6.5] - 2026-08-12

## [0.6.4] - 2026-08-12

## [0.6.3] - 2026-08-11
### Changed
- **`rfed` CLI now uses the `FedSync` auto-sync engine** instead of a manual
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

## [0.6.2] - 2026-08-11

## [0.6.1] - 2026-08-05

## [0.6.0] - 2026-08-05
### Added
- **IFAC (Interface Authentication Code) wiring** (work doc #28): the
  node-side interfaces gain `networkName`/`passphrase`/`ifacSize` options and
  seal/verify packets at the serialize/deserialize chokepoints via the shared
  `Interface._sealRaw`/`_openRaw` helpers. Spawned sub-interfaces (TCP server,
  AutoInterface peers, HTTP server peers) propagate the IFAC config to their
  children. See `@reticulum/core` for the IFAC primitives.
- **UDP interface** (`src/interfaces/udp.js`, `UDPInterface`, work doc #26): the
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
- **Dual-mode rfed/LXMF CLI runner** (work doc #27): `rfed.js` now runs an
  rfed node and/or an LXMF propagation node (`--lxmf-propagation`, `--no-rfed`)
  sharing one Reticulum instance + identity + interface. Per-role limit/TTL
  flags (`--storage-limit-mb`, `--blob-ttl-days`, `--deferred-ttl-days`,
  `--lxmf-message-ttl-days`) + LXMF options (`--lxmf-stamp-cost`,
  `--lxmf-peering-cost`, `--propagation-peer`, `--autopeer`,
  `--autopeer-max-cost`).
- **LXMF message-store filesystem persistence**: `loadLXMFStore(dir)` /
  `saveLXMFStore(dir, store)` (`storage/lxmf.js`) persist the propagation-node
  message store as `propagation_messages.rmp` (msgpack), mirroring the rfed
  FS adapter.
- **rfed CLI: backup failover scheduling** (work doc #25, Phase 6). The
  runner now schedules `tickBackupDelivery()` every 30s (push own subs to the
  backup, prune stale, fail over for offline owners, chain re-push) and exposes
  `--primary-node`, `--secondary-node` (repeatable), `--owner-offline-secs`,
  `--trusted-backup-peer` (repeatable), and `--backup-interval`.
- **rfed filesystem persistence + CLI runner** (work doc #25).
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

## [0.5.3] - 2026-08-02

## [0.5.2] - 2026-08-01

## [0.5.1] - 2026-08-01

## [0.5.0] - 2026-07-31
### Added
- Per-interface traffic counting for the Node.js interfaces. `TCPClientInterface`,
  `LocalClientInterface`, `HTTPClientInterface`, `HTTPServerExchangeClient` and
  the `AutoInterface` spawned peers now record cumulative `rxb`/`txb` byte
  counters (and expose `getStats()`) inherited from the base `Interface`, so
  apps can show transfer rates for any transport. See the `@reticulum/core`
  changelog for the base-class statistics API.
- RNode serial backend (`src/interfaces/rnode-serial.js`,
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
- `FileStorageAdapter` implements the new secret-slot pair
  `loadOwnedRatchets`/`saveOwnedRatchets` for a local destination's owned
  ratchet private-key ring, written at `<dir>/owned_ratchets/<hash>.key`. Like
  `identity.key`, the file is mode `0o600` and its directory `0o700`, so the
  secret key material is owner-only regardless of the process umask.
- `@reticulum/node` is now also tested on Deno

## [0.4.5] - 2026-07-27
- The HTTP POST exchange server (the PHP-router replacement, listening
  on an open port with no authentication) now caps the request body
  (`maxRequestBodyBytes`, default 2 MiB) *before* any auth or JSON.parse and
  responds 413, so a single anonymous oversized POST can no longer OOM the
  process. Inbound `packets` are capped at `maxBatchPackets` with per-entry size
  filtering (matching the outbound cap), the session-token comparison is now
  constant-time via `crypto.timingSafeEqual`, and the Node HTTP server gets
  explicit `requestTimeout`/`headersTimeout` (slowloris defense).
- `FileStorageAdapter.saveKey` writes the identity private-key file
  with mode `0o600` and its containing directory with `0o700`. Node's default
  `0o666` resolves to `0o644` after a typical umask, leaving the key that *is*
  the node's cryptographic address world-readable to other local users.

## [0.4.4] - 2026-07-24

## [0.4.3] - 2026-07-24
### Fixed
- JSR package score: satisfy the "no slow types" scoring criterion. JSR's fast
  type-check does not auto-resolve a sibling `.d.ts` for a JavaScript
  entrypoint, so the entrypoint now carries a
  `/* @ts-self-types="…types/…d.ts" */` directive pointing at its generated
  declaration, and `types/` is shipped to JSR.

## [0.4.2] - 2026-07-24

## [0.4.1] - 2026-07-23

## [0.4.0] - 2026-07-23
### Added
- New package, carved out of [`@reticulum/core`](../core) (work doc #22):
  the Node.js-only Reticulum interfaces and the interface registry, so the
  core can stay browser-safe. Hosts `TCPClientInterface`/`TCPServerInterface`
  (`tcp`), `AutoInterface` (`auto`), `LocalClientInterface` (`local-client`,
  including shared-instance endpoint discovery and `~/.reticulum/config`
  parsing), `HttpPostServerInterface` (`http-server`), and the registry
  (`listInterfaces`/`getInterface`/`getSchema`/`registerInterface`, which also
  aggregates the browser-safe interfaces from `@reticulum/core`). Depends on
  `@reticulum/core`.
- `FileStorageAdapter` (`src/storage/file.js`, work doc #16): the Node.js
  reference `StorageAdapter`, exported from the package index. Constructed with
  a client-chosen root folder — `new FileStorageAdapter(directory)` — under
  which it writes `<dir>/identity.key` and `<dir>/<namespace>/<key>.bin`. Uses
  `node:fs/promises` (non-blocking); reads return `null`/`[]` on missing
  records, `delete` is idempotent, and a guard rejects path-traversing keys /
  namespaces. `examples/*` now import it instead of each carrying an inline
  loadKey/saveKey-only copy.
