# Reticulum Network System: JavaScript Implementation Specification (RETICULUM-JS)

## 1. Architectural Overview and Objectives

This document outlines the technical specification for a clean-room, zero-dependency JavaScript implementation of the Reticulum Network System (RNS).

The architecture is strictly bound to native ES6 modules, `Uint8Array`, `DataView`, and the Web Crypto API. It has no NPM runtime dependencies, so the resulting codebase stays in working order for years, and is less susceptible to supply-chain vulnerabilities.

This implementation is optimized to operate as a "leaf node" transport layer. The project can add functionality for building Reticulum transport nodes later.

### 1.1 Dependency and import boundaries

The codebase is an npm-workspaces monorepo (see §2). Only the **core package** (`packages/core`) must stay browser-safe: its public entry point (`src/index.js`) and every module in its **static import graph** must remain free of runtime dependencies beyond the [WinterTC Minimum Common API](https://min-common-api.proposal.wintertc.org/). Paths written as `src/...` in this section are relative to the core package.

- **No Node.js imports are reachable from the core `index.js`.** Files that `src/index.js` imports through static `import` statements (`src/core`, `src/crypto`, `src/transport`, `src/webrtc`, and the browser-safe entries under `src/interfaces`) **must not** import Node.js dependencies. This ban includes the `node:` core libraries (`node:net`, `node:http`, `node:dgram`, `node:fs`, and more). A browser bundler (webpack, tsdown or rolldown, vite, esbuild, rollup) then never pulls Node-only code into a browser build, with zero per-tool configuration. Node-builtin interfaces and `src/utils/netinfo.js` (`node:os`) live in the `@reticulum/node` companion.

- **Functionality that needs third-party or Node-only libraries must do one of these:**
  1. Wire in through **dependency injection**, so the core has no static `import` of the dependency, and the caller supplies the concrete implementation. This is exactly how bz2 compression works: `new Reticulum({ compressionProvider })` threads down to `Resource` and `Link` as `options.bz2`. `@digitaldefiance/bzip2-wasm` is a devDependency only. **Or:**
  2. Live in a **separate package** that imports from `@reticulum/core` and injects its concrete runtime. The dependency direction is one-way: companions depend on the core, and the core never depends on a companion. The companions are `@reticulum/node` (the Node-builtin interfaces TCP, AutoInterface, LocalClient, and HTTP POST server, plus the interface registry), `@reticulum/webrtc-node` (a werift-based `createPeerConnection` factory for the core's WebRTC transport), and `@reticulum/websocket-server-node` (a WebSocket **server** on `ws`).

Interfaces built on `node:` libraries (for example `tcp.js` and `local_client.js`) therefore **do not live in the core package at all**. Node consumers import them from the `@reticulum/node` companion. Browser consumers do not use them.

### 1.2 Logging

All diagnostic output goes through `log(module, message, level)` in `src/utils/log.js`, and never through `console.*` directly. The `LogLevel` enum is aligned with the Python reference `RNS.LOG_*` (`RNS/__init__.py:65-74`), so the names, the ordering, and the numeric values match Python exactly. **Always reference a level by its `LogLevel` name, and never by a raw number.** Numbers are a convenience for the `RETICULUM_LOG_LEVEL` environment variable and `setLogLevel`, not for call sites.

The active threshold defaults to `NOTICE` (Python's `LOG_NOTICE`). A message prints when `level <= threshold`. The choice of level is primarily a *visibility* decision, so pick the level by what the operator must see by default:

| Level | Use for |
|-------|---------|
| `CRITICAL` | unrecoverable failures that abort a subsystem |
| `ERROR` | operation failed, but the node continues |
| `WARNING` | degraded but recoverable condition (for example a bad PRF, or an HMU sequencing error) |
| `NOTICE` | **default-visible** operational events: engine init, interface attached or removed, destination registered, link established, peer discovered |
| `INFO` | one notch above default, useful progress that is off by default |
| `VERBOSE` | detailed step-by-step flow for tracing a single operation |
| `DEBUG` | per-method diagnostic detail |
| `PATHING` | path and route resolution, plus announce processing detail |
| `EXTREME` | per-packet and per-byte dumps (full frame hex, raw ciphertext) |

Call-site authors must keep two consequences in mind:

- **`log(module, message)` defaults to `DEBUG`,** and is thus *hidden* by default. Anything that must appear at the default verbosity (the `NOTICE` row above) must pass an explicit `LogLevel.NOTICE` (or lower). Bare calls count as debug noise.
- **Message bodies must be cheap to build.** `log()` always evaluates its arguments (including any template-string interpolation) before the threshold check discards them. For `EXTREME` and `PATHING` dumps that are expensive to format (a large `toHex()` of whole frames), gate the work on the threshold, for example `if (getLogLevel() >= LogLevel.EXTREME) log("Mod", hexDump(), LogLevel.EXTREME)`. A production node then pays nothing for them.

Operators control the threshold in three ways, with the highest precedence first: the `Reticulum({ logLevel })` constructor option, the `RETICULUM_LOG_LEVEL` environment variable (read once at module load, by name or number), and the `NOTICE` default. The exported `setLogLevel()` and `getLogLevel()` adjust it at runtime. Both accept a name or a number.

### 1.3 No singletons (instance-scoped state)

**No module-level or class-level mutable state.** All mutable state (caches, registries, tables, and schedulers) lives on an instance that constructor injection supplies: `Reticulum` owns a `TransportCore`, and the `TransportCore` owns the `IdentityCache`, the `Persistor`, and the interface set. No mutable state lives on a class static or a module-level variable.

The rule exists because of a real failure mode, not for aesthetics. Node (and most ESM environments) dedupe modules by **resolved file path**, not by version. An install tree with two physical copies of `@reticulum/core` (a stale hoisted copy that blocks npm dedupe, plus nested fresh copies under each dependent) runs **two module instances** in one process, and each instance evaluates the classes twice. Class-level statics then silently diverge (see the "split-brain" outage in work doc #37: a production node ingested announces into one copy's identity cache, while a dependent package read a forever-empty cache from the other). Instance scoping makes module duplication harmless. Two copies of a stateless class share everything through the one `Reticulum` instance that the embedding app passes around.

Concretely:

- **Core internal state** is instance state. `TransportCore` holds the path table, the hashlist, the dedup tags, and the identity, ratchet, and receipt caches through `IdentityCache`. Each `TransportCore` owns fresh maps, so two `Reticulum` instances in one process are fully isolated. The historical class statics (`Destination.knownDestinations` and `knownRatchets`, `PacketReceipt.receipts`) are **removed**. Callers reach the caches through the transport instance: `rns.transport.recallIdentity(hash)`, `rememberIdentity(...)`, `recallRatchet(hash)`, `rememberRatchet(...)`, `findReceipt(hash)`, `trackReceipt(receipt)`.
- **Dependent packages** (`@reticulum/lxmf`, `@reticulum/rfed`, and more) never touch core class statics. They hold the `Reticulum` instance from their construction, and use its transport's instance methods.
- **A per-copy module token** (`CORE_INSTANCE_TOKEN`, a fresh object per physical module evaluation) plus `warnIfFragmented(name, myToken, rns.coreInstanceToken)` lets a dependent detect a fragmented install at first boot, and warn loudly about it. With instance scoping, fragmentation is no longer fatal for shared state.
- **Tests** that need cache isolation construct separate `TransportCore` or `Reticulum` instances. Isolation is the default.

When you add new state, use this checklist: if the state must outlive a single call, put it on an instance that you hand to whoever needs it. A class static is acceptable only for immutable constants (protocol values, well-known names).

---

## 2. Package Structure

The project is an npm-workspaces monorepo: a zero-dependency, browser-safe **core** package plus small **companion** packages that add Node-only or external-dependency interfaces. The core uses native ES Modules with a domain-driven structure. Cryptographic operations stay isolated from network transport and application logic.

```text
reticulum-js/                                 # private monorepo root (npm workspaces)
├── packages/
│   ├── core/                                 # CORE — zero-dep, browser-safe
│   │   └── src/
│   │       ├── crypto/                       # Web Crypto wrappers (keys, ciphers, token, hmac, pkcs7)
│   │       ├── core/                         # domain logic (identity, destination, packet, resource, …)
│   │       ├── transport/                    # mesh routing + link mgmt (link, channel, buffer,
│   │       │                                 #   hdlc/kiss-framer, discovery, transport, router)
│   │       ├── webrtc/                       # WebRTC transport signaling (DI-first)
│   │       ├── interfaces/                   # browser-safe I/O ONLY
│   │       │   ├── base.js                   # Interface base class
│   │       │   ├── http.js                   # HttpPostClientInterface (fetch)
│   │       │   ├── rnode.js                  # RNodeInterface base (transport-agnostic KISS/RNode protocol)
│   │       │   ├── rnode-webserial.js        # RNodeWebSerialInterface (navigator.serial backend)
│   │       │   ├── websocket.js              # WebSocketClientInterface
│   │       │   └── webrtc.js                 # WebRTCInterface (wraps an RTCDataChannel)
│   │       ├── utils/                        # encoding, log, msgpack, stamper (PoW stamps)
│   │       └── index.js                      # public API exports
│   ├── lxmf/                                 # LXMF messaging (message, router, propagation, …)
│   │   └── src/                              #   — @reticulum/lxmf, depends on core
│   ├── rfed/                                 # rfed federation (node, client, channels, blobs, sync)
│   │   └── src/                              #   — @reticulum/rfed, depends on core + lxmf
│   ├── node/                                 # Node-builtin interfaces + registry
│   │   └── src/
│   │       ├── interfaces/                   # auto, tcp, local_client, http_server, rnode-serial, registry
│   │       ├── utils/                        # netinfo (node:os)
│   │       └── index.js
│   ├── webrtc-node/                          # werift-backed createPeerConnection
│   └── websocket-server-node/                # ws-backed WebSocketServerInterface
└── …
```

The dependency direction is one-way: every companion depends on `@reticulum/core`, and the core never depends on a companion.

---

## 3. Cryptographic Subsystem

To achieve byte-for-byte compatibility with the Python RNS reference, the cryptographic layer maps directly to `globalThis.crypto.subtle`.

### 3.1 Primitives

* **Signatures:** Ed25519, with a 64-byte signature on each packet payload.
* **Key Exchange:** Ephemeral X25519 (ECDH).
* **Key Derivation:** HKDF with SHA-256.
* **Symmetric Encryption:** AES-128-CBC.

### 3.2 Key Management and Memory

Web Crypto requires `ArrayBuffer`, while standard network manipulation uses `Uint8Array`. The implementation must use zero-copy `.subarray()` slicing and extract the `.buffer` precisely to prevent memory corruption.

### 3.3 Link Establishment (ECIES Flow)

Link establishment relies on a chained asynchronous Promise flow to derive the symmetric operational key.

```javascript
export class LinkEncryption {
    static async deriveLinkKey(localPrivateX25519, remotePublicX25519, salt) {
        // 1. ECDH Shared Secret
        const sharedSecretBits = await crypto.subtle.deriveBits(
            { name: "X25519", public: remotePublicX25519 },
            localPrivateX25519,
            256
        );

        // 2. Import Master Key for HKDF
        const hkdfMasterKey = await crypto.subtle.importKey(
            "raw", sharedSecretBits, { name: "HKDF" }, false, ["deriveKey"]
        );

        // 3. Derive 128-bit AES-CBC Key
        return await crypto.subtle.deriveKey(
            {
                name: "HKDF", hash: "SHA-256", salt: salt,
                info: new Uint8Array([0x52, 0x4e, 0x53]) // "RNS" protocol info
            },
            hkdfMasterKey,
            { name: "AES-CBC", length: 128 },
            false, // Non-extractable for memory security
            ["encrypt", "decrypt"]
        );
    }
}

```

---

## 4. Binary Framing and Serialization

RNS enforces a compact binary wire format. Serialization relies heavily on `DataView` for Big-Endian network byte order and bitwise manipulation.

### 4.1 Header Bitmasking

The first byte (Byte 0) of an RNS packet contains dense routing flags.

```javascript
function buildHeaderByteZero(ifacFlag, headerType, contextFlag, packetType) {
    let byte0 = 0x00;
    byte0 |= (ifacFlag & 0x01) << 7;
    byte0 |= (headerType & 0x01) << 6;
    byte0 |= (contextFlag & 0x01) << 5;
    byte0 |= (packetType & 0x0F);
    return byte0;
}

```

### 4.2 Packet Construction

The implementation allocates each packet exactly to its required byte length, to prevent memory bloat.

```javascript
export class PacketSerializer {
    static serialize(destinationHash, contextByte, payloadBytes, packetType) {
        const totalLength = 19 + payloadBytes.length;
        const buffer = new ArrayBuffer(totalLength);
        const view = new DataView(buffer);
        const uint8 = new Uint8Array(buffer);

        view.setUint8(0, buildHeaderByteZero(0, 0x00, 0, packetType)); // Byte 0: Flags
        view.setUint8(1, 0x00);                                        // Byte 1: Hops
        uint8.set(destinationHash, 2);                                 // Byte 2-17: Dest Hash
        view.setUint8(18, contextByte);                                // Byte 18: Context
        uint8.set(payloadBytes, 19);                                   // Byte 19+: Payload

        return uint8;
    }
}

```

---

## 5. Network Interfaces and Native Streams

The implementation manages concurrency through the native Web Streams API, not legacy event emitters. The streams give automatic backpressure handling.

### 5.1 The Interface Abstract Base

All physical connections conform to a standard Interface class. Applications can then swap TCP (on Node.js or Deno runtimes) and WebSockets (in browsers) without changes.

### 5.2 Stream Framing (`TransformStream`)

Stream-oriented interfaces (TCP, and the local Unix socket) pipe raw byte chunks through a `TransformStream`. The stream reassembles the chunks into complete RNS packets before it hands them to the transport layer. Two interchangeable framers mirror the Python reference's `HDLC` and `KISS` classes (see `PROTOCOL-SPEC.md` §8):

- **HDLC** (`src/transport/hdlc-framer.js`) does `0x7E` and `0x7D` byte-stuffing. It is the default for TCP and the local client interface.
- **KISS** (`src/transport/kiss-framer.js`) does `FEND` and `FESC` byte-stuffing with a `CMD_DATA` command byte. Serial and RNode interfaces use it. You can also select it on TCP (`framing: "kiss"`, matching Python's `kiss_framing`) and WebSocket (`framing: "kiss"`, for RNode-style KISS-over-WS peers).

Message-oriented transports (WebSocket in its default `raw` mode) send one RNS packet per binary message and need no framing transform.

---

## 6. Mesh Integration and Application Boundary

To keep the initial scope small, the JS implementation operates as a non-routing **leaf node**. It connects to an existing Python RNS (or other Reticulum) transport node over WebSocket or TCP.

### 6.1 The Announce Mechanism

To become reachable, the application constructs and transmits an `AnnouncePacket`.

1. **Construct the payload:** `[Destination Hash (16 bytes)] + [Ed25519 Public Key (32 bytes)] + [App Data]`
2. **Sign the payload:** Use `crypto.subtle.sign` to generate a 64-byte Ed25519 signature over the payload.
3. **Assemble and transmit:** Append the signature to the raw payload, attach the RNS header, and push the result down the active interface stream.

### 6.2 Application Layer Handoff

High-level classes extend the native `EventTarget` to provide a clean, DOM-like API for the application layer.

```javascript
// Example Application Boundary implementation
const myAppDest = new Destination(myIdentity, Destination.IN, Destination.SINGLE, "myapp", "feature");

myAppDest.addEventListener('link', (event) => {
    const activeLink = event.detail.link;

    // Pipe the decrypted, ordered RNS stream directly into your app
    activeLink.readable
        .pipeTo(WritableStreamFromMyApp);
});
```
