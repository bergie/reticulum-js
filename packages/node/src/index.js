/**
 * @file index.js
 * @description @reticulum/node: Node.js-only Reticulum interfaces and the
 *   interface registry, as a companion to the zero-dependency, browser-safe
 *   `@reticulum/core` core.
 *
 * These interfaces use Node.js built-in modules (`node:net`, `node:dgram`,
 * `node:http`, `node:crypto`, and more) and so live outside the browser-safe core.
 * Import the interface you need directly, for example:
 *
 *   import { TCPClientInterface, getInterface } from "@reticulum/node";
 *
 * The registry aggregates every built-in interface (including the
 * browser-safe ones from `@reticulum/core`) so a Node process can discover
 * interface configuration schemas by id.
 */

/* @ts-self-types="../types/src/index.d.ts" */

export { AutoInterface } from "./interfaces/auto.js";
export {
  BackboneClientInterface,
  BackboneInterface,
  getFastFlappingState,
  resetFastFlappingState,
} from "./interfaces/backbone.js";
export { HttpPostServerInterface } from "./interfaces/http_server.js";
export { LocalClientInterface } from "./interfaces/local_client.js";
export {
  getInterface,
  getSchema,
  listInterfaces,
  registerInterface,
} from "./interfaces/registry.js";
export {
  RNodeSerialInterface,
  RNodeSerialInterface as RNodeInterface,
} from "./interfaces/rnode-serial.js";
export { TCPClientInterface, TCPServerInterface } from "./interfaces/tcp.js";
export { UDPInterface } from "./interfaces/udp.js";
export { FileStorageAdapter } from "./storage/file.js";
export {
  loadLXMFStore,
  saveLXMFStore,
} from "./storage/lxmf.js";
export {
  loadRFedStores,
  saveRFedStores,
} from "./storage/rfed.js";
// Optional fast stamp engine (work doc #45): Node.js consumers may opt in to
// replace @reticulum/core's WebCrypto default with a node:crypto engine that
// caches workblocks and runs stamping in a worker thread. Importing this
// module has no side effects — only an explicit useNodeStamper() call
// installs the engine.
export {
  nodeStamper,
  stampWorkerRunning,
  stopNodeStamper,
  useNodeStamper,
} from "./utils/stamper.js";
