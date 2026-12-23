# @reticulum/wasm-stamper

Fast WASM proof-of-work stamp engine for reticulum-js. It is the browser counterpart of the `@reticulum/node` fast stamper.

## Why

`@reticulum/core`'s default stamp engine is pure WebCrypto, so it runs everywhere the library does. WebCrypto cannot clone hash state, and the LXMF proof-of-work stamp needs exactly that:

- The workblock build makes three async WebCrypto calls per HKDF round for the ~750 KiB memory-hard workblock. At the standard 3000 rounds, that is about 15 000 `importKey` and `sign` round-trips, roughly a second of CPU per message.
- The stamp search re-hashes the entire `workblock || stamp` buffer on every trial, because `crypto.subtle.digest` has no equivalent of `hash.copy()`. A stamp search at cost 16 (about 65 000 expected trials) takes tens of seconds in a browser, and mostly blocks the main thread.

This package installs an engine that uses the hand-tuned WebAssembly SHA-256 of [hash-wasm](https://github.com/Daninet/hash-wasm). WASM hashers can `save()` and `load()` their state, which is the capability WebCrypto lacks. The engine absorbs the workblock once, and each trial then hashes only the 32-byte stamp against the cached midstate.

## Usage

```js
import { useWasmStamper } from "@reticulum/wasm-stamper";

useWasmStamper();
// That is all. Stamping in @reticulum/core, @reticulum/lxmf and
// @reticulum/rfed now runs on the fast engine.
```

Installation is explicit and opt-in. When you import `@reticulum/core` alone, stamping behavior does not change. Call `setStamper(null)` (from `@reticulum/core/src/utils/stamper.js`) to switch back to the WebCrypto default.

## Performance

Measured on an Apple M-series laptop (Node WebCrypto as the browser proxy. Browsers show the same magnitudes):

| Operation | WebCrypto default | wasm-stamper | Node engine |
| --- | --- | --- | --- |
| Workblock build (3000 rounds) | about 950 ms | about 100 ms | about 60 ms |
| Stamp-search trial | about 800 µs | about 2.5 µs | about 3 µs |
| `generateStamp` cost 8 | about 1.0 s | about 90 ms | about 65 ms |
| `generateStamp` cost 16 | about 30 to 44 s | about 360 ms | about 95 ms |

The engine is hybrid. Workblock build and stamp search run on WASM. The engine yields to the event loop whenever a synchronous stretch exceeds about 8 ms. This wall-clock budget keeps the worst-case main-thread block at about one half-frame regardless of device speed (measured at 8.7 ms over a 1.15-million-trial search). One-shot hashing and validation stay on native `crypto.subtle`, which absorbs large workblocks faster than WASM and keeps message validation fast on receivers. The engine unrefs the WASM yield channel on Node and Bun, so the package never holds a server process open at exit. The Node engine additionally runs stamping in a worker thread and caches workblocks, so it remains the best choice where `node:crypto` is available.

## Compatibility

- Workblocks are byte-identical to the WebCrypto default engine and the Python `LXMF.LXStamper` reference.
- Stamp validity uses the same `SHA256(workblock || stamp) <= 2^(256 - targetCost)` boundary as every other engine. Stamps from any engine validate under every other engine.
- The generation path never touches `crypto.subtle` (only `crypto.getRandomValues`), so stamp generation also works outside browser Secure Contexts.

## License

Licensed under the [EUPL 1.2](https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12).
