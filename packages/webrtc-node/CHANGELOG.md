# Changelog

## [Unreleased]

## [0.11.0] - 2026-12-05

## [0.10.2] - 2026-11-24

## [0.10.1] - 2026-11-24

## [0.10.0] - 2026-11-24

## [0.9.13] - 2026-10-18

## [0.9.12] - 2026-10-17

## [0.9.11] - 2026-10-17

## [0.9.10] - 2026-10-17

## [0.9.9] - 2026-10-16
- Upgrade `werift` from `^0.23.0` to `^0.25.0`, resolving the `ip` SSRF advisory (GHSA-2p57-rm9w-gvfp) in its dependency chain

## [0.9.8] - 2026-10-10

## [0.9.7] - 2026-10-05

## [0.9.6] - 2026-10-04

## [0.9.5] - 2026-10-04

## [0.9.4] - 2026-10-03

## [0.9.3] - 2026-10-03

## [0.9.2] - 2026-09-27

## [0.9.1] - 2026-09-27

## [0.9.0] - 2026-09-21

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
- **Documented the re-exported `RTCPeerConnection`**: added a doc comment on the
  `export { RTCPeerConnection }` statement describing the package's intent. The
  symbol's declaration lives in `werift`, so `deno doc`/JSR read werift's own
  doc for the type (this local comment documents intent rather than moving the
  package's 50% symbol-doc figure, which is structural to the single external
  re-export).

## [0.6.1] - 2026-08-05

## [0.6.0] - 2026-08-05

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
- New package (work doc #22): supplies the `createPeerConnection` factory
  backed by [werift](https://github.com/shinyoshiaki/werift) that the core's
  `WebRTCSignaling` ([`@reticulum/core`](../core)) expects via dependency
  injection, closing the WebRTC transport loop on Node (Node has no native
  `RTCPeerConnection`). Re-exports werift's `RTCPeerConnection`. Depends on
  `@reticulum/core` and `werift`.
