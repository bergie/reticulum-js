/**
 * Resource fragmentation protocol tests (PROTOCOL-SPEC.md §10).
 *
 * Covers sender preparation (encrypt-whole-then-slice, hashmap, integrity
 * material), the SDU/HASHMAP_MAX_LEN sizing, and end-to-end single-segment
 * transfers over a loopback link pair — including a large transfer that
 * exceeds HASHMAP_MAX_LEN parts (exercising RESOURCE_HMU), optional bz2
 * compression via an injected module, map_hash-based placement, and
 * advertisement rejection.
 */
import "../helpers/cheap-stamps.js";
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import { Destination, Direction } from "../../src/core/destination.js";
import { Identity } from "../../src/core/identity.js";
import {
  ContextType,
  DestType,
  Packet,
  PacketType,
} from "../../src/core/packet.js";
import { Resource, ResourceStatus } from "../../src/core/resource.js";
import {
  ResourceAdvertisement,
  ResourceFlag,
} from "../../src/core/resource_advertisement.js";
import { Link, LinkStatus } from "../../src/transport/link.js";
import { toHex } from "../../src/utils/encoding.js";
import { MicroMsgPack } from "../../src/utils/msgpack.js";
import { waitFor } from "../helpers/wait-for.js";

/**
 * Loopback transport. Delivery is deferred to a separate microtask so that
 * inbound packets never process re-entrantly inside the sender's send() call —
 * mirroring real network latency and avoiding rxQueue deadlocks on the
 * synchronous event loop.
 */
class MockTransport {
  constructor() {
    /** @type {Packet[]} */
    this.receivedPackets = [];
    /** @type {Map<string, Link>} */
    this.links = new Map();
    /** @type {Map<string, Destination>} */
    this.destinations = new Map();
    this.peer = null;
  }
  /** @param {Uint8Array} hash @param {Link} link */
  addLink(hash, link) {
    this.links.set(toHex(hash), link);
  }
  removeLink(hash) {
    this.links.delete(toHex(hash));
  }
  /** @param {Uint8Array} hash @param {Destination} dest */
  addDestination(hash, dest) {
    this.destinations.set(toHex(hash), dest);
  }
  /** @param {Packet} packet */
  async sendPacket(packet) {
    this.receivedPackets.push(packet);
    if (this.peer) {
      const peer = this.peer;
      Promise.resolve()
        .then(() => peer._route(packet))
        .catch((err) => {
          // Surface routing errors without crashing the process.
          console.error(
            "MockTransport route error:",
            String(err).slice(0, 120),
          );
        });
    }
    return true;
  }
  /** @param {Packet} packet */
  async _route(packet) {
    const dh = toHex(packet.destinationHash);
    if (this.links.has(dh)) {
      await this.links.get(dh).receive(packet);
    } else if (this.destinations.has(dh)) {
      const dest = this.destinations.get(dh);
      if (packet.packetType === PacketType.LINKREQUEST) {
        const link = await Link.accept(dest, this, packet);
        this.addLink(link.linkId, link);
      }
    }
  }
}

/**
 * @returns {Promise<{ initiator: Link, responder: Link, tInit: MockTransport, tResp: MockTransport }>}
 */
async function makePair() {
  const responderIdentity = await Identity.generate();
  const transportI = new MockTransport();
  const transportR = new MockTransport();
  transportI.peer = transportR;
  transportR.peer = transportI;

  const responderDest = await Destination.create(
    "responder",
    Direction.IN,
    DestType.SINGLE,
    responderIdentity,
    /** @type {any} */ ({ transport: transportR }),
  );
  transportR.addDestination(responderDest.destinationHash, responderDest);

  const initiatorDest = await Destination.create(
    "responder",
    Direction.OUT,
    DestType.SINGLE,
    responderIdentity,
    /** @type {any} */ ({ transport: transportI }),
  );

  const initiator = await Link.initiate(initiatorDest, transportI);
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const responder = [...transportR.links.values()][0];
    if (
      initiator.status === LinkStatus.ACTIVE &&
      responder &&
      responder.status === LinkStatus.ACTIVE
    ) {
      return { initiator, responder, tInit: transportI, tResp: transportR };
    }
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`handshake did not complete (initiator=${initiator.status})`);
}

/**
 * Runs a full sender→receiver transfer and asserts the reassembled data.
 * @param {object} opts
 * @param {number} opts.size
 * @param {boolean} [opts.compress]
 */
async function runTransfer({ size, compress = false }) {
  const { initiator, responder } = await makePair();

  /** @type {any} */
  let bz2;
  if (compress) {
    bz2 = {
      // Toy RLE that only round-trips for buffers of identical bytes.
      compress: (/** @type {Uint8Array} */ data) =>
        new Uint8Array([
          data[0],
          data.length & 0xff,
          (data.length >> 8) & 0xff,
        ]),
      decompress: (/** @type {Uint8Array} */ compressed) => {
        const len = compressed[1] | (compressed[2] << 8);
        return new Uint8Array(len).fill(compressed[0]);
      },
    };
    responder.bz2 = bz2;
  }

  const payload = new Uint8Array(size).fill(size & 0xff || 7);
  const resource = new Resource({ data: payload, link: initiator, bz2 });
  await resource.advertise();
  assert.strictEqual(resource.status, ResourceStatus.ADVERTISED);

  /** @type {Resource|null} */
  let incoming = null;
  responder.addEventListener("resource", (event) => {
    incoming = /** @type {CustomEvent} */ (event).detail.resource;
  });

  await Promise.all([
    resource.whenComplete(),
    new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (incoming && incoming.status === ResourceStatus.COMPLETE) {
          clearInterval(poll);
          resolve(incoming);
        } else if (
          incoming &&
          (incoming.status === ResourceStatus.FAILED ||
            incoming.status === ResourceStatus.CORRUPT ||
            incoming.status === ResourceStatus.REJECTED)
        ) {
          clearInterval(poll);
          reject(new Error(`incoming failed: ${incoming.status}`));
        }
      }, 5);
      setTimeout(() => {
        clearInterval(poll);
        reject(new Error("transfer timed out"));
      }, 5000);
    }),
  ]);

  assert.ok(incoming, "responder must have accepted an incoming resource");
  assert.strictEqual(incoming.status, ResourceStatus.COMPLETE);
  assert.deepStrictEqual(
    Array.from(/** @type {Uint8Array} */ (incoming.data)),
    Array.from(payload),
  );
}

describe("Resource sizing (§10.2/§10.4)", () => {
  test("SDU = mtu - HEADER_MAX_SIZE(35) - IFAC_MIN_SIZE(1) = 464 at mtu 500", async () => {
    const { initiator } = await makePair();
    const r = new Resource({ data: new Uint8Array(1), link: initiator });
    assert.strictEqual(r.sdu, 464);
    assert.strictEqual(r.hashmapMaxLen, 74);
  });

  test("sender slices into ceil(size/SDU) parts and builds a hashmap", async () => {
    const { initiator } = await makePair();
    const data = new Uint8Array(1000).fill(0x42);
    const r = new Resource({ data, link: initiator, autoCompress: false });
    await r.advertise();
    assert.strictEqual(r.totalParts, Math.ceil(r.totalSize / r.sdu));
    assert.strictEqual(r.hashmap.length, r.totalParts);
    assert.ok(r.hashmap.every((mh) => mh.length === 4));
    // integrity material over the uncompressed plaintext + salt
    const expectedHash = await Identity.fullHash(
      new Uint8Array([...data, .../** @type {Uint8Array} */ (r.randomHash)]),
    );
    assert.deepStrictEqual(Array.from(r.hash), Array.from(expectedHash));
  });

  test("hashmap collision guard regenerates the salt rather than emitting duplicates", async () => {
    // Two identical parts would collide on map_hash unless the salt rotates.
    const { initiator } = await makePair();
    const data = new Uint8Array(2000).fill(0x55); // > 1 part, all identical
    const r = new Resource({ data, link: initiator, autoCompress: false });
    await r.advertise();
    const seen = new Set(r.hashmap.map((h) => toHex(h)));
    assert.strictEqual(
      seen.size,
      r.hashmap.length,
      "map_hashes must be unique",
    );
  });
});

describe("Resource end-to-end transfer (§10)", () => {
  test("tiny payload (single part, < HASHMAP_MAX_LEN)", async () => {
    await runTransfer({ size: 100 });
  });

  test("medium payload (several parts, still < HASHMAP_MAX_LEN)", async () => {
    await runTransfer({ size: 5000 });
  });

  test("large payload (> HASHMAP_MAX_LEN parts, exercises RESOURCE_HMU)", async () => {
    // 50KB / SDU(464) ≈ 108 parts > 74 -> receiver must pull a hashmap update.
    await runTransfer({ size: 50_000 });
  });

  test("transfers with injected bz2 compression round-trip", async () => {
    await runTransfer({ size: 2000, compress: true });
  });

  test("a bz2 compressor failure falls back to uncompressed transfer", async () => {
    // §RNS 1.5.1 (c1d7c12b): the Python reference wraps bz2.compress in a
    // try/except and sends uncompressed when compression throws.
    const { initiator, responder } = await makePair();
    const payload = new Uint8Array(2000).fill(0x44);
    const resource = new Resource({
      data: payload,
      link: initiator,
      /** @type {any} */
      bz2: {
        compress: () => {
          throw new Error("compressor exploded");
        },
        decompress: () => {
          throw new Error("should never be called");
        },
      },
    });
    await resource.advertise();
    assert.strictEqual(resource.compressed, false);

    /** @type {Resource|null} */
    let incoming = null;
    responder.addEventListener("resource", (event) => {
      incoming = /** @type {CustomEvent} */ (event).detail.resource;
    });

    await resource.whenComplete();
    await new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (incoming && incoming.status === ResourceStatus.COMPLETE) {
          clearInterval(poll);
          resolve(incoming);
        } else if (incoming && incoming.status === ResourceStatus.FAILED) {
          clearInterval(poll);
          reject(new Error("transfer failed"));
        }
      }, 5);
      setTimeout(() => reject(new Error("timeout")), 5000);
    });
    assert.deepStrictEqual(
      Array.from(/** @type {Uint8Array} */ (incoming.data)),
      Array.from(payload),
    );
  });

  test("parts are placed by map_hash index, not arrival order", async () => {
    // Build a sender in-process (no wire traffic) and a mirror receiver, then
    // deliver parts in REVERSE. Placement is by map_hash index lookup, so the
    // reassembled buffer must still be byte-correct regardless of order.
    const { initiator, responder } = await makePair();
    const payload = new Uint8Array(2000).fill(0x33);
    const sender = new Resource({
      data: payload,
      link: initiator,
      autoCompress: false,
    });
    await sender._prepareSender();

    const incoming = new Resource({ link: responder });
    incoming.status = ResourceStatus.TRANSFERRING;
    incoming.totalSize = sender.totalSize;
    incoming.uncompressedSize = sender.uncompressedSize;
    incoming.totalParts = sender.totalParts;
    incoming.hash = sender.hash;
    incoming.randomHash = sender.randomHash;
    incoming.parts = new Array(sender.totalParts).fill(null);
    incoming.hashmap = sender.hashmap.slice();
    incoming.receivedCount = 0;
    incoming.compressed = false;
    incoming.outstanding = sender.totalParts; // suppress auto requestNext

    for (let i = sender.totalParts - 1; i >= 0; i--) {
      await incoming.receivePart(/** @type {Uint8Array} */ (sender.parts[i]));
    }
    assert.strictEqual(incoming.status, ResourceStatus.COMPLETE);
    assert.deepStrictEqual(
      Array.from(/** @type {Uint8Array} */ (incoming.data)),
      Array.from(payload),
    );
  });
});

describe("Resource advertisement rejection (§10.9)", () => {
  test("an oversized advertisement is rejected and no transfer starts", async () => {
    const { initiator, responder } = await makePair();
    responder.maxResourceSize = 1000;

    const payload = new Uint8Array(5000).fill(0x99);
    const sender = new Resource({ data: payload, link: initiator });
    await sender.advertise();

    await assert.rejects(
      () =>
        Promise.race([
          sender.whenComplete(),
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error("timeout")), 3000),
          ),
        ]),
      /rejected|failed/i,
      "sender should observe the rejection",
    );
    assert.strictEqual(responder.incomingResources.size, 0);
  });
});

describe("Resource part-count bomb defense (§10.4)", () => {
  /** Minimal link mock for direct Resource.accept tests (no network). */
  function mockLink(mtu = 500) {
    return {
      mtu,
      linkId: new Uint8Array(16).fill(0xaa),
      registered: null,
      _registerIncomingResource(r) {
        this.registered = r;
      },
      async send() {},
    };
  }

  /** Builds a RESOURCE_ADV packet around an advertisement. */
  function advPacket(link, adv) {
    return new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: link.linkId,
      contextByte: ContextType.RESOURCE_ADV,
      payload: adv.pack(),
    });
  }

  test("rejects a huge `n` paired with a tiny `t` instead of OOM-allocating parts", async () => {
    const link = mockLink();
    const adv = new ResourceAdvertisement({
      t: 100, // tiny encrypted size (well under the size cap)
      d: 100,
      n: 50_000_000, // the attack: absurd part count → would OOM via new Array(n).fill
      h: new Uint8Array(32).fill(0x01),
      r: new Uint8Array(4).fill(0x02),
      o: new Uint8Array(32).fill(0x03),
      i: 1,
      l: 1,
      f: 0,
      m: new Uint8Array(0),
    });

    const accepted = await Resource.accept(link, advPacket(link, adv));
    assert.strictEqual(
      accepted,
      null,
      "the bomb advertisement must be rejected",
    );
    assert.strictEqual(
      link.registered,
      null,
      "no Resource was ever allocated/registered for it",
    );
  });

  test("rejects `n` larger than `t` (each part must carry at least one byte)", async () => {
    const link = mockLink();
    const adv = new ResourceAdvertisement({
      t: 10,
      d: 10,
      n: 11, // impossible for legitimate data
      h: new Uint8Array(32).fill(0x01),
      r: new Uint8Array(4).fill(0x02),
      o: new Uint8Array(32).fill(0x03),
      i: 1,
      l: 1,
      f: 0,
      m: new Uint8Array(0),
    });
    const accepted = await Resource.accept(link, advPacket(link, adv));
    assert.strictEqual(accepted, null);
  });

  test("accepts a well-formed advertisement (guard does not over-reject)", async () => {
    const link = mockLink();
    // sdu at mtu 500 = 500 - 35 - 1 = 464; t=1000 → expectedParts = ceil(1000/464) = 3.
    const adv = new ResourceAdvertisement({
      t: 1000,
      d: 1000,
      n: 3,
      h: new Uint8Array(32).fill(0x01),
      r: new Uint8Array(4).fill(0x02),
      o: new Uint8Array(32).fill(0x03),
      i: 1,
      l: 1,
      f: 0,
      m: new Uint8Array(12), // 3 map_hashes
    });
    const accepted = await Resource.accept(link, advPacket(link, adv));
    assert.ok(accepted, "legitimate advertisement must be accepted");
    assert.strictEqual(accepted.totalParts, 3);
  });

  test("rejects an advertisement whose hashmap fragment exceeds the part count", async () => {
    const link = mockLink();
    const adv = new ResourceAdvertisement({
      t: 1000,
      d: 1000,
      n: 3,
      h: new Uint8Array(32).fill(0x01),
      r: new Uint8Array(4).fill(0x02),
      o: new Uint8Array(32).fill(0x03),
      i: 1,
      l: 1,
      f: 0,
      m: new Uint8Array(16), // 4 map_hashes for a 3-part transfer
    });
    const accepted = await Resource.accept(link, advPacket(link, adv));
    assert.strictEqual(accepted, null, "oversized hashmap must be rejected");
  });
});

describe("Resource hashmap-update bounds (§10.7)", () => {
  function mockLink(mtu = 500) {
    return {
      mtu,
      linkId: new Uint8Array(16).fill(0xaa),
      async send() {},
      _registerIncomingResource() {},
      _unregisterIncomingResource() {},
      _unregisterOutgoingResource() {},
    };
  }

  /** hash(32) ‖ msgpack([segment, hashmap-bytes]) — the RESOURCE_HMU body. */
  function hmuBody(resourceHash, segmentIndex, mapHashes) {
    const segment = new Uint8Array(mapHashes * 4).fill(0x5a);
    const inner = MicroMsgPack.encode([segmentIndex, segment]);
    const body = new Uint8Array(32 + inner.length);
    body.set(resourceHash, 0);
    body.set(inner, 32);
    return body;
  }

  test("applies an in-bounds HMU and cancels on one that exceeds totalParts", async () => {
    const link = mockLink();
    const adv = new ResourceAdvertisement({
      t: 2000,
      d: 2000,
      n: 5,
      h: new Uint8Array(32).fill(0x01),
      r: new Uint8Array(4).fill(0x02),
      o: new Uint8Array(32).fill(0x03),
      i: 1,
      l: 1,
      f: 0,
      m: new Uint8Array(8), // 2 initial map_hashes
    });
    const packet = new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: link.linkId,
      contextByte: ContextType.RESOURCE_ADV,
      payload: adv.pack(),
    });
    const resource = await Resource.accept(link, packet);
    assert.ok(resource, "advertisement accepted");

    // In-bounds continuation: 2 known + 2 incoming ≤ 5 parts.
    await resource.hashmapUpdate(hmuBody(resource.hash, 0, 2));
    assert.strictEqual(resource.hashmap.length, 4);
    assert.strictEqual(resource.status, ResourceStatus.TRANSFERRING);

    // 4 known + 2 incoming > 5 parts: the transfer must be cancelled
    // (buffers dropped) instead of growing the hashmap — the Python
    // reference pre-allocates to total_parts so growth is impossible.
    await resource.hashmapUpdate(hmuBody(resource.hash, 0, 2));
    assert.strictEqual(
      resource.status,
      ResourceStatus.FAILED,
      "out-of-bounds HMU must cancel the transfer",
    );
    assert.strictEqual(resource.hashmap.length, 4, "no further growth");
  });
});

describe("Resource progress + API", () => {
  test("getProgress reports 0..1 as parts arrive", async () => {
    const { initiator } = await makePair();
    const r = new Resource({ data: new Uint8Array(2000), link: initiator });
    r.totalParts = 4;
    r.receivedCount = 0;
    assert.strictEqual(r.getProgress(), 0);
    r.receivedCount = 2;
    assert.strictEqual(r.getProgress(), 0.5);
    r.receivedCount = 4;
    assert.strictEqual(r.getProgress(), 1);
  });

  test("advertisement packet has context RESOURCE_ADV and contextFlag false", async () => {
    const { initiator, tInit } = await makePair();
    tInit.receivedPackets.length = 0;

    const r = new Resource({ data: new Uint8Array(100), link: initiator });
    await r.advertise();
    // Give the deferred send a tick to append to receivedPackets.
    await new Promise((res) => setTimeout(res, 20));
    const adv = tInit.receivedPackets.find(
      (p) => p.contextByte === ContextType.RESOURCE_ADV,
    );
    assert.ok(adv, "must emit a RESOURCE_ADV");
    assert.strictEqual(
      adv.contextFlag,
      false,
      "contextFlag must be false (§2.1)",
    );
    assert.strictEqual(adv.packetType, PacketType.DATA);
    assert.strictEqual(adv.destinationType, DestType.LINK);
  });
});

describe("RNS 1.6.0 resource advertisement parity", () => {
  function advPacket(link, adv) {
    return new Packet({
      packetType: PacketType.DATA,
      destinationType: DestType.LINK,
      destinationHash: link.linkId,
      contextByte: ContextType.RESOURCE_ADV,
      payload: adv.pack(),
    });
  }

  test("app_flag round-trips through the advertisement flags byte", async () => {
    const link = { linkId: new Uint8Array(16).fill(1), mdu: 431 };
    const adv = new ResourceAdvertisement({
      t: 100,
      d: 100,
      n: 1,
      h: new Uint8Array(32).fill(1),
      r: new Uint8Array(4).fill(2),
      o: new Uint8Array(32).fill(3),
      i: 1,
      l: 1,
      f: ResourceFlag.APP_FLAG | ResourceFlag.HAS_METADATA,
      m: new Uint8Array(0),
    });
    assert.strictEqual(adv.appFlag, true);
    assert.strictEqual(adv.hasMetadata, true);
    const decoded = ResourceAdvertisement.unpack(advPacket(link, adv).payload);
    assert.strictEqual(decoded.appFlag, true, "bit 6 survives the wire");
  });

  test("sender sets bit 6 when the resource carries app_flag", async () => {
    const { initiator, responder } = await makePair();
    const payload = new Uint8Array(400).fill(9);
    const resource = new Resource({ data: payload, link: initiator });
    resource.appFlag = true;
    /** @type {Uint8Array[]} */
    const advPayloads = [];
    const originalSend = initiator.send.bind(initiator);
    initiator.send = async (/** @type {Packet} */ pkt) => {
      if (pkt.contextByte === ContextType.RESOURCE_ADV) {
        advPayloads.push(pkt.payload);
      }
      return originalSend(pkt);
    };
    await resource.advertise();
    assert.ok(advPayloads.length >= 1, "advertisement went out");
    const adv = ResourceAdvertisement.unpack(advPayloads[0]);
    assert.strictEqual(adv.appFlag, true, "sender advertises bit 6");

    // Receiver decodes it (the incoming resource surfaces on the responder).
    /** @type {Resource|null} */
    let incoming = null;
    responder.addEventListener("resource", (event) => {
      incoming = /** @type {CustomEvent} */ (event).detail.resource;
    });
    await waitFor(() => incoming);
    assert.ok(incoming, "responder accepted the advertisement");
    assert.strictEqual(
      /** @type {Resource} */ (incoming).appFlag,
      true,
      "receiver decodes app_flag",
    );
  });

  test("advertisements exceeding the link MDU defer the initial hashmap", async () => {
    const { initiator, responder } = await makePair();
    // Shrink the negotiated MTU so the packed advertisement overflows: the
    // 16-byte request id inflates the base fields past the mantissa-table's
    // 134-byte overhead estimate, leaving no room for any hashmap fragment.
    initiator.mtu = 216;
    responder.mtu = 216;

    const payload = new Uint8Array(4096).fill(3);
    const resource = new Resource({ data: payload, link: initiator });
    resource.appFlag = true;
    resource.requestId = crypto.getRandomValues(new Uint8Array(64)); // push the packed advertisement past the MDU

    /** @type {Uint8Array[]} */
    const advPayloads = [];
    /** @type {Packet[]} */
    const reqs = [];
    const origInitiatorSend = initiator.send.bind(initiator);
    initiator.send = async (/** @type {Packet} */ pkt) => {
      if (pkt.contextByte === ContextType.RESOURCE_ADV) {
        advPayloads.push(pkt.payload);
      }
      return origInitiatorSend(pkt);
    };
    const origResponderSend = responder.send.bind(responder);
    responder.send = async (/** @type {Packet} */ pkt) => {
      if (pkt.contextByte === ContextType.RESOURCE_REQ) {
        reqs.push(pkt);
      }
      return origResponderSend(pkt);
    };

    /** @type {Resource|null} */
    let incoming = null;
    responder.addEventListener("resource", (event) => {
      incoming = /** @type {CustomEvent} */ (event).detail.resource;
    });

    await resource.advertise();
    assert.ok(advPayloads.length >= 1, "advertisement went out");
    const firstAdv = ResourceAdvertisement.unpack(advPayloads[0]);
    assert.strictEqual(firstAdv.appFlag, true, "bit 6 advertised");
    assert.strictEqual(
      firstAdv.m.length,
      0,
      "initial hashmap was MDU-stripped",
    );

    await Promise.all([
      resource.whenComplete(),
      new Promise((resolve, reject) => {
        const poll = setInterval(() => {
          if (
            incoming &&
            /** @type {Resource} */ (incoming).status ===
              ResourceStatus.COMPLETE
          ) {
            clearInterval(poll);
            resolve(null);
          } else if (
            incoming &&
            [
              ResourceStatus.FAILED,
              ResourceStatus.CORRUPT,
              ResourceStatus.REJECTED,
            ].includes(/** @type {Resource} */ (incoming).status)
          ) {
            clearInterval(poll);
            reject(new Error(`incoming failed: ${incoming.status}`));
          }
        }, 5);
        setTimeout(() => {
          clearInterval(poll);
          reject(new Error("transfer timed out"));
        }, 8000);
      }),
    ]);

    assert.ok(advPayloads.length >= 1);
    const adv = ResourceAdvertisement.unpack(advPayloads[0]);
    assert.strictEqual(adv.m.length, 0, "initial hashmap was MDU-stripped");
    assert.ok(reqs.length >= 1, "receiver requested the hashmap");
    assert.strictEqual(
      reqs[0].payload[0],
      0xfe,
      "first req carries HASHMAP_IS_EMPTY",
    );
    assert.deepStrictEqual(
      Array.from(incoming.data),
      Array.from(payload),
      "transfer completed via the deferred hashmap",
    );
  });
});
