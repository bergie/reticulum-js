# Reticulum connectivity in the browser

The aim of this project is to make JavaScript applications able to fully participate in Reticulum networks in both Node.js and the browser. The browser sandbox brings some limitations, primarily that applications cannot make direct TCP socket connections.

Because of this, reticulum-js applications in the browser must operate with an interface that the Reticulum Python reference implementation does not support out of the box.

The currently supported interfaces are:

* **WebSockets**: the JavaScript client can connect to a Reticulum daemon that supports the WebSocket interface. Drop-in implementations exist, including https://github.com/nilu96/rnsWebsocketInterface
* **HTTP POST exchange**: the client polls an HTTP exchange server (a Reticulum "backbone") with plain `POST` requests. No WebSockets, no open ports, and no persistent connection are involved. This is the most friendly option for firewalls and shared hosting. See [HTTP POST exchange](#http-post-exchange) below.
* **WebRTC**: peer-to-peer connection between WebRTC-capable Reticulum nodes. The nodes use another transport to exchange connectivity details. See [WebRTC Transport docs](WebRTC_Transport.html).

See [Custom Interfaces](https://reticulum.network/manual/examples.html#example-custominterface) in Reticulum documentation.

## Make interfaces configurable

As networking situations differ, users must be able to configure their own Reticulum interfaces. Supply a reasonable default, but also provide a user interface for the configuration.

reticulum-js interfaces supply JSON Schemas for their configuration parameters. This schema can drive a dynamic user interface for the setup.

## RNode

One more option connects the browser to a microcontroller that runs the [microReticulum Firmware](https://github.com/attermann/microReticulum_Firmware). These RNodes support KISS-framed WebSockets, and let browser applications talk to other Reticulum instances over LoRa.

## HTTP POST exchange

As an alternative to WebSockets, reticulum-js ships an **HTTP POST exchange** transport (`HttpPostClientInterface`, registered as `http-client`). The client never holds an open connection: it periodically POSTs its queued outbound packets to an exchange server, and receives any queued inbound packets in the HTTP response. The poll interval adapts: it is roughly 1 second while traffic flows, and a few seconds when idle.

This is the most permissive browser connectivity option. Because it is just plain HTTP, it works in situations where WebSockets do not:

* shared hosting that does not allow long-lived connections or the WebSocket upgrade handshake
* strict corporate proxies and firewalls that block or break WebSockets
* delivery through CDNs and reverse proxies

The trade-off is latency. Delivery is bounded by the poll interval, not near instant as with a persistent WebSocket. The transport is therefore best for messaging-style traffic (for example LXMF or chat), not for high-throughput links.

The exchange server is a Reticulum backbone that browser clients (and other nodes) attach to as interfaces. Two server implementations are compatible with the client:

* **`HttpPostServerInterface`**: a Node.js server that this project ships, and a drop-in replacement for the PHP router. It spawns one interface per registered client, and keeps per-client queues in memory. See `src/interfaces/http_server.js`.
* The standalone [Reticulum Post](https://github.com/jrl290/Reticulum-post) PHP router, for environments where PHP is easier to deploy than Node.js.

## Hosting a default server

If you plan to release a browser application that uses reticulum-js, host at least one server that your clients can use as the default connection point. The options are an `rnsd` instance with the `WebSocketServerInterface`, or an HTTP exchange backbone (`HttpPostServerInterface` in Node.js, or the Reticulum Post PHP router).

The ideal setup ships a list of default servers, and each client connects to a random server from that list at startup.
