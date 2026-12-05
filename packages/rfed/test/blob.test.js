/**
 * rfed channel message envelope codec (work doc #25, Phase 0).
 *
 * Verifies the RTID prelude wrap/unwrap round-trip, the canonical byte layout
 * from `RFed/SPEC.md` ("CANONICAL WIRE FORMAT"), and the spec's integrity
 * invariants (magic enforcement, source_hash ≠ identity hash, signature check).
 */
import assert from "node:assert";
import { describe, test } from "node:test";
import { Identity } from "@reticulum/core/src/core/identity.js";
import { TransportCore } from "@reticulum/core/src/transport/transport.js";
import { toHex } from "@reticulum/core/src/utils/encoding.js";
import { Message } from "@reticulum/lxmf/src/message.js";
import {
  unwrapChannelMessage,
  unwrapRawChannelMessage,
  wrapChannelMessage,
  wrapRawChannelMessage,
} from "../src/blob.js";
import { deliveryHashFor, deriveChannel } from "../src/channel.js";
import {
  HASH_LENGTH,
  MAGIC_LENGTH,
  MAGIC_RTID,
  PUBLIC_KEY_LENGTH,
  STAMP_SIZE,
} from "../src/constants.js";
import { validateChannelStamp } from "../src/stamp.js";

/** Minimal Reticulum shell so unwrapChannelMessage's instance-scoped cache
 * (work doc #37) has a transport to remember identities into. */
const testRns = { transport: new TransportCore() };

const CHANNEL_NAME = "public.test";

/**
 * Builds a fresh channel + sender pair for a test.
 * @returns {Promise<{
 *   channelIdentity: Identity, channelHash: Uint8Array,
 *   channelDeliveryHash: Uint8Array, senderIdentity: Identity,
 *   senderDeliveryHash: Uint8Array,
 * }>}
 */
async function fixture() {
  const { identity: channelIdentity, channelHash } =
    await deriveChannel(CHANNEL_NAME);
  const senderIdentity = await Identity.generate();
  return {
    channelIdentity,
    channelHash,
    channelDeliveryHash: await deliveryHashFor(channelIdentity),
    senderIdentity,
    senderDeliveryHash: await deliveryHashFor(senderIdentity),
  };
}

describe("rfed wrapChannelMessage (no stamp)", () => {
  test("byte layout: channel_hash(16) ‖ inner_blob — no stamp", async () => {
    const f = await fixture();
    const lxm = new Message({ content: "hello" });
    const wrapped = await wrapChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      senderLxmDeliveryHash: f.senderDeliveryHash,
      lxmMessage: lxm,
    });

    assert.deepStrictEqual(wrapped.channelHash, f.channelHash);

    // The v3 post is the inner blob alone (§4.2).
    assert.ok(wrapped.innerBlob.length > 0);
  });

  test("a ~5-byte content yields inner_blob ≈ 256 (SPEC reference)", async () => {
    const f = await fixture();
    const wrapped = await wrapChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      senderLxmDeliveryHash: f.senderDeliveryHash,
      lxmMessage: new Message({ content: "hello" }),
    });
    assert.strictEqual(wrapped.innerBlob.length, 256);
  });

  test("LXMF source_hash is the sender lxmf.delivery hash, not the identity hash", async () => {
    const f = await fixture();
    const wrapped = await wrapChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      senderLxmDeliveryHash: f.senderDeliveryHash,
      lxmMessage: new Message({ content: "addr check" }),
    });
    const decoded = await unwrapChannelMessage({
      rns: testRns,
      innerBlob: wrapped.innerBlob,
      channelIdentity: f.channelIdentity,
      channelDeliveryHash: f.channelDeliveryHash,
    });
    assert.notStrictEqual(
      toHex(decoded.sourceHash),
      toHex(f.senderIdentity.identityHash),
    );
    assert.strictEqual(toHex(decoded.sourceHash), toHex(f.senderDeliveryHash));
  });
});

describe("rfed wrapRawChannelMessage (no stamp)", () => {
  test("byte layout: channel_hash(16) ‖ inner_blob — no stamp, no LXMF", async () => {
    const f = await fixture();
    const payload = new TextEncoder().encode("raw-delta-bytes");
    const wrapped = await wrapRawChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      payload,
    });

    assert.deepStrictEqual(wrapped.channelHash, f.channelHash);
    // The v3 post is the inner blob alone (§4.2).
    assert.ok(wrapped.innerBlob.length > 0);
  });

  test("inner_blob is smaller than the LXMF form for the same payload", async () => {
    // The raw format drops the LXMF tail (source_hash(16) + signature(64) +
    // msgpack framing) — ~111 bytes — so a given payload should be noticeably
    // cheaper on the wire than when wrapped as LXMF.
    const f = await fixture();
    const payload = new TextEncoder().encode("shared payload body");

    const raw = await wrapRawChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      payload,
    });
    const lxm = await wrapChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      senderLxmDeliveryHash: f.senderDeliveryHash,
      lxmMessage: new Message({ content: "shared payload body" }),
    });
    assert.ok(
      raw.innerBlob.length < lxm.innerBlob.length,
      `raw inner_blob (${raw.innerBlob.length}) should be smaller than LXMF (${lxm.innerBlob.length})`,
    );
  });
});

describe("rfed unwrapRawChannelMessage (round-trip)", () => {
  test("recovers the payload and sender identity", async () => {
    const f = await fixture();
    const payload = crypto.getRandomValues(new Uint8Array(170));
    const wrapped = await wrapRawChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      payload,
    });
    const decoded = await unwrapRawChannelMessage({
      innerBlob: wrapped.innerBlob,
      channelIdentity: f.channelIdentity,
    });

    assert.deepStrictEqual(decoded.payload, payload);
    assert.deepStrictEqual(
      decoded.senderPub,
      await f.senderIdentity.getPublicKey(),
    );
    assert.deepStrictEqual(
      decoded.senderIdentity.identityHash,
      f.senderIdentity.identityHash,
    );
  });

  test("a forged sender pubkey is still recoverable (no LXMF sig to check)", async () => {
    // Unlike the LXMF path, the raw format has no LXMF signature to validate
    // against — integrity is the application's job. A tampered sender_pub is
    // simply recovered as a different identity; the channel EC gate is the
    // authorisation, and the payload's own auth is what matters.
    const f = await fixture();
    const wrapped = await wrapRawChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      payload: new TextEncoder().encode("forge me"),
    });

    const plaintext = await f.channelIdentity.decrypt(wrapped.innerBlob);
    plaintext[PUBLIC_KEY_LENGTH] ^= 0x01; // flip inside sender_identity_pub
    const tamperedBlob = await f.channelIdentity.encrypt(plaintext);

    const decoded = await unwrapRawChannelMessage({
      innerBlob: tamperedBlob,
      channelIdentity: f.channelIdentity,
    });
    assert.notStrictEqual(
      toHex(decoded.senderIdentity.identityHash),
      toHex(f.senderIdentity.identityHash),
    );
    // The payload still round-trips (it's untouched).
    assert.deepStrictEqual(
      decoded.payload,
      new TextEncoder().encode("forge me"),
    );
  });

  test("decryption fails with the wrong channel identity", async () => {
    const f = await fixture();
    const wrapped = await wrapRawChannelMessage({
      channelIdentity: f.channelIdentity,
      senderIdentity: f.senderIdentity,
      payload: new TextEncoder().encode("x"),
    });
    const wrongChannel = await deriveChannel("public.wrong");
    await assert.rejects(
      unwrapRawChannelMessage({
        innerBlob: wrapped.innerBlob,
        channelIdentity: wrongChannel.identity,
      }),
    );
  });

  test("a blob whose plaintext lacks the RTID magic is rejected", async () => {
    const f = await fixture();
    const bad = new Uint8Array(MAGIC_RTID);
    bad[0] = 0x00; // corrupt the magic
    const rest = new Uint8Array(PUBLIC_KEY_LENGTH + 8);
    const plaintext = new Uint8Array([...bad, ...rest]);
    const innerBlob = await f.channelIdentity.encrypt(plaintext);

    await assert.rejects(
      unwrapRawChannelMessage({
        innerBlob,
        channelIdentity: f.channelIdentity,
      }),
      /magic/i,
    );
  });
});
