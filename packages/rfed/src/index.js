/**
 * @module @reticulum/rfed
 * @description rfed: the RFed standard (version 3) for reticulum-js.
 *
 * Wire-compatible with the upstream Python node (`RFed/python/`, the
 * canonical reference): one `rfed.link` address per node, a hello-gated link
 * session (§3), channels (§4), Distros (§5), wakes (§6), backup (§7) and
 * node peer sync (§9). Phase 1 of the port covers §2, §3, §4 and §10.
 *
 * Depends on `@reticulum/lxmf` (message format, stamps) and
 * `@reticulum/core` (RNS stack). For the leanest possible graph, import a
 * single symbol from its module file (for example `@reticulum/rfed/src/node.js`).
 * Importing from this barrel pulls in every rfed module.
 */

/* @ts-self-types="../types/src/index.d.ts" */

export {
  unwrapChannelMessage,
  unwrapRawChannelMessage,
  wrapChannelMessage,
  wrapRawChannelMessage,
} from "./blob.js";
export { channelPath, deliveryHashFor, deriveChannel } from "./channel.js";
export { RFedClient } from "./client.js";
/** rfed protocol constants (destination names, paths, limits, expiry, and more). */
export * as RFedConstants from "./constants.js";
export { DeferredQueue } from "./deferred_queue.js";
export { ItemStore } from "./item_store.js";
export { LinkSessions } from "./link_sessions.js";
export { RFedNode } from "./node.js";
export {
  channelStampValue,
  channelStampWorkblock,
  generateChannelStamp,
  STAMP_SIZE as RFED_STAMP_SIZE,
  validateChannelStamp,
} from "./stamp.js";
export { SubscriptionTable } from "./subscription.js";
