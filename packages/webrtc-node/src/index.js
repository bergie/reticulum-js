/**
 * @module @reticulum/webrtc-node
 * @description @reticulum/webrtc-node: Node.js WebRTC support for the
 *   zero-dependency, browser-safe `@reticulum/core` core.
 *
 * Node.js has no native `RTCPeerConnection`. The core's `WebRTCSignaling`
 * (in `@reticulum/core`) is dependency-injection-first: it accepts a
 * `createPeerConnection` factory and only falls back to the browser global.
 * This package supplies that factory, backed by
 * [werift](https://github.com/shinyoshiaki/werift), closing the loop for Node:
 *
 * ```js
 * import { WebRTCSignaling } from "@reticulum/core";
 * import { createPeerConnection } from "@reticulum/webrtc-node";
 *
 * const signaling = new WebRTCSignaling({ rns, createPeerConnection });
 * ```
 */

/* @ts-self-types="../types/src/index.d.ts" */

import { RTCPeerConnection } from "werift";

/**
 * Node.js `RTCPeerConnection` implementation, re-exported from
 * [werift](https://github.com/shinyoshiaki/werift). The browser-safe core never
 * imports this directly. Pass it (or {@link createPeerConnection}) to the
 * core's WebRTC signaling as a dependency injection.
 */
export { RTCPeerConnection };

/**
 * Factory returning a new werift `RTCPeerConnection`, suitable as the
 * `createPeerConnection` option to
 * {@link import("@reticulum/core/src/webrtc/signaling.js").WebRTCSignaling}.
 *
 * The returned object is duck-compatible with the `RTCPeerConnection` shape the
 * core's WebRTC transport expects (`createDataChannel`, `createOffer`,
 * `createAnswer`, `setLocalDescription`, `setRemoteDescription`,
 * `addIceCandidate`, `close`, and more), so it can be used wherever the browser global
 * would be.
 *
 * @param {ConstructorParameters<typeof RTCPeerConnection>[0]} [config] -
 *   Optional werift configuration, for example `{ iceServers }` for STUN and TURN.
 * @returns {RTCPeerConnection}
 */
export function createPeerConnection(config) {
  return new RTCPeerConnection(config);
}
