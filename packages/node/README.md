# @reticulum/node

Node.js-only Reticulum interfaces and the interface registry, as a companion to the zero-dependency, browser-safe [`@reticulum/core`](../core/README.md) core.

## Why this package exists

The `@reticulum/core` core must stay browser-safe (no `node:` specifiers, no external runtime dependencies). Several interfaces are built on Node.js built-in modules (`node:net`, `node:dgram`, `node:http`, `node:crypto`, `node:fs`, `node:os`, `node:path`): TCP, the zero-config IPv6-multicast `AutoInterface`, the local shared-instance client, and the HTTP POST exchange server. They live here, in this companion, so importing `@reticulum/core` in a browser never pulls in Node builtins.

## Installation

```sh
npm install @reticulum/node
```

This depends on [`@reticulum/core`](https://www.npmjs.com/package/@reticulum/core), [`@reticulum/lxmf`](https://www.npmjs.com/package/@reticulum/lxmf), and [`@reticulum/rfed`](https://www.npmjs.com/package/@reticulum/rfed) automatically. The rfed CLI runner and the store persistence helpers use the lxmf and rfed packages.

## Usage

Import the interface you need from the package entry:

```js
import { Reticulum } from "@reticulum/core";
import {
  AutoInterface,
  LocalClientInterface,
  TCPClientInterface,
} from "@reticulum/node";

const rns = new Reticulum();

// Attach to a running shared `rnsd` if one is available, else dial TCP directly.
const shared = await LocalClientInterface.connectToSharedInstance();
if (shared) {
  rns.addInterface(shared, true);
} else {
  const tcp = new TCPClientInterface({ host: "127.0.0.1", port: 42424 });
  await tcp.connect();
  rns.addInterface(tcp, true);
}
```

## What is included

| Export | Interface id | Node builtins | Notes |
| --- | --- | --- | --- |
| `TCPClientInterface` and `TCPServerInterface` | `tcp-client` and `tcp-server` | `node:net`, `node:stream` | Optional HDLC or KISS framing |
| `AutoInterface` | `auto` | `node:dgram` | Zero-config IPv6-multicast peering on a LAN |
| `LocalClientInterface` | `local-client` | `node:net`, `node:fs`, `node:os`, `node:path`, `node:buffer`, `node:stream` | Shared-instance client and `~/.reticulum/config` discovery |
| `HttpPostServerInterface` | `http-server` | `node:crypto`, `node:http` | In-memory Reticulum-post exchange server |

### Interface registry

The registry aggregates every built-in interface, including the browser-safe ones from `@reticulum/core`. A Node process can then enumerate interfaces and look up their configuration schemas by id:

```js
import {
  getInterface,
  getSchema,
  listInterfaces,
  registerInterface,
} from "@reticulum/node";

for (const meta of listInterfaces()) {
  console.log(meta.id, meta.title);
}
```

## License

Licensed under the [EUPL 1.2](https://interoperable-europe.ec.europa.eu/collection/eupl/eupl-text-eupl-12). See the [monorepo README](../core/README.md) for project-wide information.
