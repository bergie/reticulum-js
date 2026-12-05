# Changelog

## [Unreleased]

## [0.11.0] - 2026-12-05

## [0.10.2] - 2026-11-24

## [0.10.1] - 2026-11-24

## [0.10.0] - 2026-11-24
### Security
- `parsePack`/`inflateWithBounds` now bound pack-entry decompression: the hand-rolled DEFLATE decoder aborts as soon as its output exceeds the entry's declared size (passed as the new `maxLen` argument), and the declared size itself is capped at an absolute `MAX_ENTRY_SIZE` (512 MiB). Previously a malicious rngit node could hand a client a small pack whose entries inflate to gigabytes — the size check only ran after full decompression — an OOM via a single fetched bundle.
- `applyDelta` caps the eager `new Uint8Array(targetSize)` allocation at `MAX_DELTA_TARGET_SIZE` (256 MiB, matching the Resource reassembly cap): a crafted delta header varint can otherwise name up to ~4 GiB, which the old code allocated before any validation.

## [0.9.13] - 2026-10-18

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
### Changed
- Identity recalls during `connect()` go through `rns.transport` instead of
  the deprecated `Destination` class statics, and `connect()` warns
  (`warnIfFragmented`) when the client was bundled against a different
  physical copy of `@reticulum/core` than the provided `Reticulum` instance
  (work doc #37, split-brain safety).
### Added
- Initial `@reticulum/rngit` package: an rngit-compatible client and
  isomorphic-git transport for Git repositories over Reticulum.
- `parseRemoteUrl` / `stringifyRemoteUrl` for `rns://<hash>/<group>/<repo>`
  remote URLs.
- `RngitClient` — connects to an rngit node (`git.repositories`
  destination), identifies, and speaks the `/git/list` and `/git/fetch`
  request protocol (msgpack maps with integer keys, status-byte responses,
  bundle Resources with response metadata).
- `createRngitTransport` — an isomorphic-git `http` plugin that bridges the
  git smart-HTTP protocol onto rngit requests, so stock
  `git.fetch`/`git.clone` work against `rns://` remotes.
- `fetch` / `clone` command wrappers accepting `rns://` remote URLs.
- Bundle v2 parsing (refs, prerequisites, packfile extraction).
- Packfile thin-base resolution: rngit fetch bundles exclude objects
  reachable from the client's `have` list, so their embedded packfiles can
  carry deltas against objects that are not part of the pack. Canonical
  git refuses to keep such thin packs in `objects/pack`, so before the
  pack is handed to isomorphic-git the transport resolves external delta
  bases from the local object store and re-emits a self-contained pack
  (`fattenPack`, `resolvePack`, `buildPack`, `applyDelta` and a minimal
  inflate decoder `inflateWithBounds`).
- Push support, mirroring the reference `git-remote-rns` flows:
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
- Transfer progress: `clone`/`fetch` report isomorphic-git progress
  events (`Receiving objects`) while bundle resources download, `push`
  reports `Writing objects` while they upload. Split transfers aggregate
  completed segments with a converging total estimate.
- Live interop coverage (env-gated): the test suite can clone, fetch, push
  and delete against a real rngit node.
### Fixed
- The bundled bz2 adapter failing on payloads that do not compress: the
  wasm module sizes its destination buffer from the input length and
  errors with `BZ_OUTBUFF_FULL` whenever compression would expand the
  data (small incompressible payloads, e.g. short push bundles). The
  adapter now returns the input unchanged in that case, which the
  Resource protocol already treats as "send uncompressed".
