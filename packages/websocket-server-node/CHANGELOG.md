# Changelog

## [Unreleased]

## [0.11.0] - 2026-12-05

## [0.10.2] - 2026-11-24

## [0.10.1] - 2026-11-24

## [0.10.0] - 2026-11-24

## [0.9.13] - 2026-10-18
### Fixed
- The WebSocket server now drops a spawned client interface from its tracking set when the connection goes away. Previously every accepted connection was added but never removed — a server-side adoption never reconnects, so each disconnected client (websocket, streams, IFAC state) was pinned for the lifetime of the server, accumulating one dead interface per disconnected client on browser-facing nodes where clients reconnect aggressively.

## [0.9.12] - 2026-10-17

## [0.9.11] - 2026-10-17

## [0.9.10] - 2026-10-17

## [0.9.9] - 2026-10-16

## [0.9.8] - 2026-10-10

## [0.9.7] - 2026-10-05

## [0.9.6] - 2026-10-04

## [0.9.5] - 2026-10-04

## [0.9.4] - 2026-10-03

## [0.9.3] - 2026-10-03

## [0.9.2] - 2026-09-27

## [0.9.1] - 2026-09-27

## [0.9.0] - 2026-09-21
### Fixed
- The `wss://` client test no longer fails under **Deno**: it relies on
  `NODE_TLS_REJECT_UNAUTHORIZED = "0"` to skip verification of the self-signed
  test cert, which is a Node-only escape hatch — Deno's web-platform
  `WebSocket` has no runtime certificate bypass, so the test is skipped there
  (the Python-client interop test is unaffected; its fixture opts out of
  verification itself).

## [0.8.2] - 2026-09-19

## [0.8.1] - 2026-09-19

## [0.8.0] - 2026-09-19

## [0.7.2] - 2026-09-10

## [0.7.1] - 2026-09-09

## [0.7.0] - 2026-09-06

## [0.6.5] - 2026-08-12

## [0.6.4] - 2026-08-12

## [0.6.3] - 2026-08-11

## [0.6.2] - 2026-08-11
### Changed
- **Documented the `WebSocketServerInterfaceOptions` typedef**: added a leading
  description (it previously had only `@property` tags, which JSR does not count
  as documented). Local JSR-doc proxy now reports 100% symbol coverage.

## [0.6.1] - 2026-08-05

## [0.6.0] - 2026-08-05
### Added
- Optional TLS termination (`ssl: true` with `certFile`/`keyFile`), mirroring
  the Python reference `WebSocketServerInterface` `ssl`/`certfile`/`keyfile`
  config keys. When enabled the server wraps a Node.js `https.Server` (with the
  PEM certificate chain and private key) and hands it to `ws`, so clients
  connect over `wss://`. Needed for browser apps running in a secure context
  (HTTPS), which cannot open `ws://`. Constructor validation matches the Python
  reference: SSL requires both `certFile` and `keyFile`, and providing either
  without `ssl` is rejected. Verified interoperable in both directions with the
  Python reference over `wss://`.

## [0.5.3] - 2026-08-02

## [0.5.2] - 2026-08-01

## [0.5.1] - 2026-08-01

## [0.5.0] - 2026-07-31

## [0.4.5] - 2026-07-27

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
- New package (work doc #22): real `WebSocketServerInterface` backed by
  [ws](https://github.com/websockets/ws), replacing the stub removed from the
  [`@reticulum/core`](../core) core. Listens for inbound WebSocket
  connections and spawns a `WebSocketClientInterface` (from `@reticulum/core`) per
  accepted connection, mirroring `TCPServerInterface`. Not registered in the
  [`@reticulum/node`](../node) registry, to avoid forcing a
  `ws` dependency there. Depends on `@reticulum/core` and `ws`.
