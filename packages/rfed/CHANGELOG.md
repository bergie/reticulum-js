# Changelog

## [Unreleased]

## [0.11.0] - 2026-12-05
### Fixed
- The JSR publish dry-run panicked inside Deno's slow-types checker on `src/client.js`: the `_channel` JSDoc carried an `import("@reticulum/core")` reference nested two brace levels deep inside `Promise<{ … }>`, and Deno's type rewrite emitted the specifier change twice for that one occurrence (`Text changes were overlapping`). The nested inline type is now a top-level `ChannelEntry` typedef, and no other rfed source nests an `import()` beyond one level.
### Changed
- **Port to the RFed standard, version 3** (`../RFed/spec/RFed.md` — the standard of the new-version node; work doc #53). Phase 1 covers §2, §3, §4 and §10: one `rfed.link` destination per node with the §2 announce app_data `[name, cost|nil, version 3, backup]`; a hello-gated link session (§3.1–3.2: `no_identity`/`no_hello` refusals, one caller per link, the six-list hello answer, live-delivery link takeover); channels end to end (§4: subscribe with the wake flag, publish with a stamp made and kept under a derived id `first-16-bytes(SHA-256(channel ‖ post))`, the Channel Fanout, pull pages that ride Resources and leave the queue only when proven); Forget me (§3.6); and the §10 limits and expiry (30-day hello-renewed subscriptions, 7-day queue entries, 256/1024-tier queues, 1,000,000-byte posts, 180-day id memory outside the storage limit). The stamp validity semantics now follow §4.2 (`value >= cost - flexibility`, a missing stamp worth 0) and the default tier asks no stamp until the operator sets a cost (item 15).
- **Removed the v1 wire surface.** The split destinations (`rfed.channel.*`, `rfed.notify*`, `rfed.node`), the `rfed.delivery` inbox and presence-TTL fanout, `/rfed/offer`+`/rfed/get` manifest polling (`FedSync`, `sync.js`), node-arranged backup failover (`/rfed/backup/push`, `primaryNode`/`secondaryNodes`/`ownerOfflineSecs`), the notify registry (`NotifyRegistry`), the `BlobStore` (random ids, stamp-stripped) and the pull error codes `0xF0`/`0xF4` are gone. `RFedClient` is now the v3 device side: one link, identify, `/hello`, subscribe/publish/pull/forget. Distros (§5), wakes (§6), backup (§7), the LXMF propagation node (§8), node peer sync (§9) and the §11 transition follow in later phases; until then a silent hello is refused `no_backup` and the wake flag is recorded but not acted on.
- `@reticulum/core`: `TransportCore.recallAnnounceAppData(destinationHash)` recalls the app_data of the last-heard announce — the documented way to read the §2 announce metadata a device needs (stamp cost, protocol version, backup flag).

## [0.10.2] - 2026-11-24

## [0.10.1] - 2026-11-24

## [0.10.0] - 2026-11-24

## [0.9.13] - 2026-10-18
### Fixed
- `RFedClient` now tears down the single-shot link behind every call (subscribe, unsubscribe, oversized publish, pull, notify register/unregister/clear) when the call settles, success or failure. Previously each call abandoned its link: an idle link never expires on its own — the initiator watchdog pings, the responder pongs, and the pong refreshes `lastInboundTime` — so the zombie link (ephemeral key material, per-link maps, a 1 Hz watchdog timer) lived forever on both the client and the node, accumulating one link pair per call into heap exhaustion on busy clients and nodes. This is the remaining member of the LXMF-propagation/RFed OOM family addressed in 0.9.10–0.9.12 (verified by driving 60 subscribe calls on a loopback mesh: link tables previously grew to 60 on both ends and never drained; now they return to 0 per call and heap stays flat). The node side of the same contract was already correct — `RFedNode` peer-sync and backup-push links tear down in `finally`.
- `RFedNode.syncPeers()` and `tickBackupDelivery()` skip overlapping passes: a tick that outlives its driver's interval no longer lets the next interval start a concurrent second pass (syncing the same peer over two links at once, or draining the backup-push queue twice). Skipped passes report `0` / all-zero counts.
- Publish-path admission control, mirroring the LXMF propagation node's levers: oversized publishes arriving while `maxInboundPublishes` (default 3) transfers are already in flight are refused with RESOURCE_RCL at advertisement time; untrusted publishers are capped at `maxPublishBytes` (1 MiB) per publish; an identified publisher whose publish fails stamp validation is throttled for `stampThrottleSecs` (180 s, the LXMF `PN_STAMP_THROTTLE` lever); `trustedPublishers` (identity hashes) bypass the gates. Single-packet publishes are unaffected. This bounds what publishers can pin in transfer buffers on a busy node.

## [0.9.12] - 2026-10-17

## [0.9.11] - 2026-10-17

## [0.9.10] - 2026-10-17

## [0.9.9] - 2026-10-16
### Added

- `RFedNode` accepts a `config.stampEngine` option: a pluggable proof-of-work stamp engine (work doc #45) installed process-wide via core's `setStamper`, replacing the WebCrypto default for every stamp operation (rfed channel stamps, LXMF message stamps, propagation blob validation). Omitting it keeps the browser-safe default; `@reticulum/node` ships a fast ready-made engine (`nodeStamper`) for Node.js consumers.

### Fixed

- Inbound link handlers pass the `link_request` event's `receivingInterface` to `acceptLink`, pinning each accepted link's return path to its arrival interface (work doc #43).

## [0.9.8] - 2026-10-10

## [0.9.7] - 2026-10-05
### Fixed
- `RFedClient` now injects the compression provider (`link.bz2`) on every link it initiates — subscribe, unsubscribe, pull, notify register/unregister/clear, and oversized publish — so compressed node responses can be assembled (Reticulum PROTOCOL-SPEC.md §10.2). Previously only the publish Resource carried it, so a node that auto-compresses its responses (the Python reference does by default) failed the client with "Resource is compressed but no bz2 module was provided". Links stay uncompressed when no provider is configured.
- `RFedNode` peer-sync and backup links now carry the compression provider too — on links the node initiates (`syncWithPeer`, backup push) and on every inbound link it accepts (`rfed.node`, notify, and request destinations) — so a peer that auto-compresses (Python-style) can be understood, and the node's own oversized response Resources can compress. JS↔JS traffic is unaffected (responses default to uncompressed); this is interop hardening for auto-compressing peers.

## [0.9.6] - 2026-10-04

## [0.9.5] - 2026-10-04

## [0.9.4] - 2026-10-03
### Changed
- `/rfed/get` (MESSAGE_GET) responses are never uncapped any more (rfed upstream
  07fdab1): the per-response cap (`config.transferLimitBytes`) now defaults to
  100 MiB instead of unlimited, and a new aggregate hourly budget
  (`config.syncLimitBytes`, default 1000 MiB across all peers) refuses further
  responses until the 60-minute period rolls over — mirroring the Rust node's
  `channel_transfer_limit_mb` / `channel_sync_limit_mb` defaults.

## [0.9.3] - 2026-10-03
### Changed
- `unwrapChannelMessage` now enforces the channel prelude **key binding**
  (RFed/SPEC.md, introduced upstream 2026-09-27): the prelude sender key's own
  `lxmf.delivery` destination hash must equal the `source_hash` taken verbatim
  from the LXMF tail, checked **before** the key is remembered in Reticulum's
  known-destinations cache; a mismatching post is rejected and nothing is
  cached. Previously the prelude key was remembered unconditionally — anyone
  who knows the channel name (the channel private key is derived from it) could
  overwrite a contact's cached key by posting with a claimed `source_hash`.

## [0.9.2] - 2026-09-27

## [0.9.1] - 2026-09-27
### Fixed
- `PUBLISH_DATA_MAX` reduced 431 → 384: the historical value was derived from
  the *link* MDU, but the DATA publish path sends a **plain** packet to the
  destination — the Token envelope (ephemeral pubkey 32 ‖ iv 16 ‖ hmac 32)
  plus header and destination hash add 99 bytes over the PKCS7-padded
  payload, so a 431-byte publish packs to 531 bytes and overflows the 500 B
  MTU (Python RNS throws at pack time; on constrained interfaces the datagram
  is silently lost). The exact ceiling is 399 bytes; 384 keeps a
  block-aligned margin. Publishes of 385–431 bytes now correctly take the
  Resource path.

## [0.9.0] - 2026-09-21
### Changed
- Cache access is now instance-scoped (work doc #37): `RFedNode` / `RFedClient`
  recall identities via `rns.transport` instead of the removed `Destination`
  class statics, and `unwrapChannelMessage` now **requires** an `rns`
  (passed by `RFedClient`) so sender-identity caching travels through the
  `Reticulum` instance — a fragmented install (two physical copies of
  `@reticulum/core` in one process) shares one state. Both constructors
  warn (`warnIfFragmented`) when bundled against a different physical copy
  of core than the provided `Reticulum` instance.

## [0.8.2] - 2026-09-19
### Changed
- `RFedNode`'s `/rfed/pull` handler now answers an unidentified caller with
  the bare msgpack integer `0xF0` (`ERROR_NO_IDENTITY`) and a malformed
  payload with `0xF4` (`ERROR_INVALID_DATA`), matching the reference rfed.
  Previously both returned an empty page `([], false)` — a client could not
  distinguish refusal from an empty deferred queue.
- `RFedClient.pull()` now throws on a numeric (≥ `0xF0`) node response
  instead of silently returning an empty result, so callers can re-identify
  on a fresh link.

### Added
- Link + Resource support for channel publishes, matching the reference
  node. `rfed.channel.publish` now accepts link requests: payloads at or
  under the link MDU (431 B) still arrive as a single fire-and-forget DATA
  packet, and anything larger is sent by `RFedClient` as a Resource over a
  link and ingested identically. Previously an oversized publish was
  fragmented into packets the node silently dropped.

## [0.8.1] - 2026-09-19

## [0.8.0] - 2026-09-19
### Added
- Initial release of `@reticulum/rfed` — rfed (Reticulum Federation) for
  reticulum-js, carved out of `@reticulum/core` (work doc #35). Same modules,
  same wire format, same public symbols as the former
  `@reticulum/core/src/rfed/` subpaths: `RFedNode`, `RFedClient`, `BlobStore`,
  `FedSync`, channel/stamp/notify/subscription helpers, and the
  `RFedConstants` namespace. Wire-compatible with the Rust `rfed` reference
  (protocol version 1).
- Depends on `@reticulum/lxmf` and `@reticulum/core`. Import from the package
  root: `import { RFedNode } from "@reticulum/rfed";`. The shared PoW stamp
  primitives now live in `@reticulum/core`'s `utils/stamper.js`.
