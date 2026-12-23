# @reticulum/rfed

rfed for [reticulum-js](https://reticulum.js.org/): the RFed standard (version 3) for reticulum-js. RFed gives channels over the Reticulum Network Stack, spoken between a device and an extended LXMF propagation node. The standard lives in the [upstream RFed repository](https://github.com/jrl290/RFed) (`spec/RFed.md`). The canonical reference node is upstream's Python node, and this package aims to be wire-compatible with it.

This package implements §2 (addresses and the announce), §3 (the link and its hello), §4 (channels) and §10 (limits, expiry and tiers) of the standard. Later phases will cover Distros (§5), wakes (§6), backup (§7), the LXMF propagation node (§8), node peer sync (§9) and the transition (§11). Until then, a device's silent (backup) hello is refused with `no_backup`, and the node records a subscription's wake flag but does not act on it.

```js
import { RFedClient, RFedNode } from "@reticulum/rfed";
```

A node answers device requests on one link to its `rfed.link` address. A device identifies, says `/hello`, and the node then serves it: the device subscribes to channels, publishes stamped posts, and pulls what is queued for it. A post's id is derived from its content, so one stamp pays for one post however often it is handed over.

Requires `@reticulum/core` and `@reticulum/lxmf`. See the [reticulum-js documentation](https://reticulum.js.org/) for guides and API references.
