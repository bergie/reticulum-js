# Reticulum Network System for JavaScript

![reticulum-js logo](./assets/reticulum-js.png)

**reticulum-js** is a dependency-free JavaScript implementation of the [Reticulum Network System](https://reticulum.network/). Reticulum is a mesh networking stack designed for both local and wide-area networking. Reticulum applications can talk with each other over multiple different interfaces, ranging from TCP connections to LoRa radio. This allows building offline-first collaborative software that can work even when Internet infrastructure is compromised.

This repository is an npm-workspaces monorepo: a browser-safe **core** package plus small **companion** packages that add Node-only or external-dependency interfaces. Related Reticulum sub-protocol implementations like LXMF and RFed have their own packages.

## Packages

| Package | What it provides | Runtime deps |
| --- | --- | --- |
| [`@reticulum/core`](packages/core/README.md) | The core: Reticulum engine, Identity, Links, Resources, Channels, and the browser-safe client interfaces (HTTP, WebSocket, WebRTC) | none (zero-dependency, browser-safe) |
| [`@reticulum/node`](packages/node/README.md) | Node.js interfaces (TCP, AutoInterface, LocalClient, HTTP POST server) and the interface registry | core, lxmf, rfed (no external deps) |
| [`@reticulum/lxmf`](packages/lxmf/README.md) | Lightweight Extensible Message Format (LXMF) implementation | core (browser-safe) |
| [`@reticulum/rfed`](packages/rfed/README.md) | Reticulum Federation (RFed) implementation | core, lxmf (browser-safe) |
| [`@reticulum/rngit`](packages/rngit/README.md) | Reticulum Git (rngit) transport for [isomorphic-git](https://isomorphic-git.org/) | core, `isomorphic-git`, `@digitaldefiance/bzip2-wasm` |
| [`@reticulum/webrtc-node`](packages/webrtc-node/README.md) | `createPeerConnection` factory on werift, for the core's WebRTC transport on Node | core, `werift` |
| [`@reticulum/websocket-server-node`](packages/websocket-server-node/README.md) | Inbound WebSocket **server** interface, built on `ws` | core, `ws` |
| [`@reticulum/wasm-stamper`](packages/wasm-stamper/README.md) | Opt-in fast proof-of-work stamp engine for browsers. WASM SHA-256 with hash-state cloning (hash-wasm). About 10 to 300 times faster than the WebCrypto default stamper | core, `hash-wasm` |

Start with [`@reticulum/core`](packages/core/README.md). The companions add interfaces the browser-safe core cannot ship, or add subprotocol support.

## Design principles

- Runs on both modern web browsers and server-side JS engines like Node.js and Deno
- Zero or minimal runtime dependencies. For compressed resources, you supply your own `bz2` implementation
- Support for various [interfaces](https://reticulum.network/manual/interfaces.html), depending on what the platform supports (a browser, for example, cannot connect to TCP interfaces)
- An asynchronous JavaScript API with Promises and Web Streams
- Type safety with JsDoc TypeScript annotations

The web platform has a strong tradition of backwards compatibility. This implementation relies only on web platform features, so the code can stay functional and maintainable for years or even decades.

**Note:** This library uses the standard Web Crypto API for all cryptographic operations. Web Crypto is available in browsers only in a [Secure Context](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts) (`https://`, `localhost`).

## Status

The project is in an early stage. We can send and receive LXMF messages, and make and serve NomadNet page requests.

At this point, the aim is for JavaScript applications to be _leaf nodes_ in a Reticulum mesh. Leaf nodes do not route traffic for others. Acting as a full _transport node_ is on the roadmap.

See the [core package README](packages/core/README.md) for building blocks, installation, and a usage example.

## Documentation

- **API docs:** [reticulum.js.org](https://reticulum.js.org/)
- **Specs:** [SPEC.md](SPEC.md)
- **Reticulum manual:** [reticulum.network/manual](https://reticulum.network/manual/)

## License

Licensed under the [EUPL 1.2](https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12).

## Development

This project is developed following [Reticulum Distributed Development](https://reticulum.network/manual/distributed.html) guidelines. The canonical source lives in `rns://adafb3153efd4d96d532568a5208b3b5/reticulum/reticulum-js`.

We also provide a sporadically updated GitHub mirror at `https://github.com/bergie/reticulum-js`.

## Discussion

See [this rns.recipes thread](https://rns.recipes/forum/showcase/reticulum-in-javascript) (also available on NomadNet `9ce92808be498e9e05590ff27cbfdfe4`).

## Acknowledgements

Prior art includes [Liam Cottle's rns.js](https://github.com/liamcottle/rns.js), [microReticulum C++ implementation](https://github.com/attermann/microReticulum/tree/master), and the [Python Reticulum Reference Implementation](https://github.com/markqvist/reticulum) itself. We have also benefited greatly from Salem Data's [Reticulum Wire Specifications](https://salemdata.net/public/reticulum/SPEC.html) work.

This project was built with the assistance of various large language models (LLMs), for conceptual planning and implementation. I acknowledge that AI code is not necessarily ideal, but at the same time, I am [busy sailing](https://lille-oe.de).

## Support Reticulum-js

[A donation to the Reticulum Project](https://reticulum.network/donate.html) is the best way to support it. If you want to support this JavaScript library directly, here are some ways:

- Ethereum: `0xFC872bA86812B2bbe90c38cfD2553F7865d04094`
- Liberapay: https://liberapay.com/bergie/
- ko-fi: https://ko-fi.com/bergius
