/**
 * @file blob.js
 * @description rfed channel message envelope codec (the "RTID" prelude).
 *
 * A channel message is a propagation-style LXMF message wrapped in the RTID
 * source-identity prelude, then EC-encrypted to the channel identity. The
 * resulting `inner_blob` is what rfed stores, syncs, and fans out verbatim.
 * Rfed never decrypts or inspects it.
 *
 * Layered wire format (`RFed/SPEC.md` "CANONICAL WIRE FORMAT"):
 * ```
 * plaintext   = "RTID"(4) ‖ sender_identity_pub(64) ‖ LXMF_tail
 * LXMF_tail   = source_hash(16) ‖ signature(64) ‖ msgpack_payload
 * inner_blob  = EC_encrypt(channel_identity.X25519_pub, plaintext)
 * rfed_payload= channel_hash(16) ‖ inner_blob ‖ stamp(32)
 * ```
 *
 * `source_hash` is the sender's `lxmf.delivery` **destination** hash, that is,
 * `truncated_hash(name_hash("lxmf.delivery") ‖ identity_hash)`, NOT the bare
 * identity hash. Integrity is the LXMF Ed25519 signature. The channel private
 * key alone does **not** protect Reticulum's known-destinations cache, because
 * the key is derived from the channel name, so anyone who knows the name holds it.
 * Receivers MUST verify the prelude key binds to `source_hash` (its
 * `lxmf.delivery` destination hash equals `source_hash`) before remembering
 * it (RFed/SPEC.md, "Key binding").
 */

import { bytesEqual, concatBytes, Identity } from "@reticulum/core";
import { LXMessage as Message } from "@reticulum/lxmf";
import { deliveryHashFor } from "./channel.js";
import {
  HASH_LENGTH,
  MAGIC_LENGTH,
  MAGIC_RTID,
  PUBLIC_KEY_LENGTH,
} from "./constants.js";

/** Byte length of the full RTID prelude: magic(4) ‖ sender_pub(64). */
const PRELUDE_LENGTH = MAGIC_LENGTH + PUBLIC_KEY_LENGTH; // 68

/**
 * Wraps an LXMF message into a rfed channel SEND payload.
 *
 * The LXMF message is serialized (signed by `senderIdentity`), the RTID
 * prelude + sender public key are prepended to the LXMF tail, the whole thing
 * is EC-encrypted to the channel identity, and the channel hash + optional PoW
 * stamp are framed around it.
 *
 * `lxmMessage.sourceHash` / `destinationHash` are forced to the correct
 * `lxmf.delivery` hashes (sender and channel respectively) so the classic
 * "source_hash is the identity hash" bug cannot occur.
 *
 * @param {Object} opts
 * @param {Identity} opts.channelIdentity - Channel's derived Identity (holds
 *   the private key used to EC-encrypt).
 * @param {Identity} opts.senderIdentity - Sender's Identity (signs the LXMF
 *   message and supplies the prelude public key).
 * @param {Uint8Array} opts.senderLxmDeliveryHash - Sender's `lxmf.delivery`
 *   destination hash (16 bytes), the LXMF `source_hash`.
 * @param {Message} opts.lxmMessage - LXMF message to wrap. `content`/`fields`
 *   are read here, and addressing is overwritten per the spec.
 * The v3 post is the inner blob alone (posts are opaque `bin` to the node,
 * §4.2), and the stamp is a separate `/channel/publish` field the device makes
 * over `channel(16) ‖ post` (§4.2), so the wrapper carries no stamp.
 * @returns {Promise<{ channelHash: Uint8Array,
 *   channelDeliveryHash: Uint8Array, innerBlob: Uint8Array }>}
 */
export async function wrapChannelMessage({
  channelIdentity,
  senderIdentity,
  senderLxmDeliveryHash,
  lxmMessage,
}) {
  const channelHash = channelIdentity.identityHash;
  const channelDeliveryHash = await deliveryHashFor(channelIdentity);

  // Force correct LXMF addressing. `source_hash` MUST be the sender's
  // lxmf.delivery destination hash, never the bare identity hash.
  lxmMessage.destinationHash = channelDeliveryHash;
  lxmMessage.sourceHash = senderLxmDeliveryHash;

  const { wireData } = await lxmMessage.serialize(senderIdentity);
  const senderPub = await senderIdentity.getPublicKey();
  // LXMF tail = wireData after the destination hash: source || sig || payload.
  const lxmfTail = wireData.subarray(HASH_LENGTH);

  const plaintext = concatBytes(MAGIC_RTID, senderPub, lxmfTail);
  const innerBlob = await channelIdentity.encrypt(plaintext);

  return {
    channelHash,
    channelDeliveryHash,
    innerBlob,
  };
}

/**
 * Wraps an arbitrary (non-LXMF) payload into a rfed channel SEND payload.
 *
 * Like {@link wrapChannelMessage} but skips LXMF serialization entirely. The
 * plaintext is just the RTID prelude (magic + sender public key) followed by
 * the raw payload bytes. The application payload is self-describing and
 * self-authenticating (for example a Dacar delta carries its own issuer hash, Ed25519
 * signature, and timestamp), so the LXMF destination/source/signature framing
 * is redundant and only wastes MTU.
 *
 * Wire format (`RFed/SPEC.md` "CANONICAL WIRE FORMAT", with the inner_blob
 * opaque to the node):
 * ```
 * plaintext   = "RTID"(4) ‖ sender_identity_pub(64) ‖ payload
 * inner_blob  = EC_encrypt(channel_identity.X25519_pub, plaintext)
 * rfed_payload= channel_hash(16) ‖ inner_blob ‖ stamp(32)?
 * ```
 *
 * The RTID prelude is retained so the message is identifiable as a rfed
 * channel message and the sender identity is recoverable by subscribers. The
 * node treats `inner_blob` opaquely (it never decrypts or inspects it), so
 * this is fully compatible with both the Rust and JS rfed nodes. Only
 * subscribers holding the channel private key can recover the payload.
 *
 * Integrity is the application's responsibility: the channel EC gate ensures
 * only authorized subscribers can produce a valid `inner_blob`, but the
 * payload itself must carry its own authentication (for example an embedded
 * Ed25519 signature) since rfed does not verify it.
 *
 * @param {Object} opts
 * @param {Identity} opts.channelIdentity - Channel's derived Identity (holds
 *   the private key used to EC-encrypt).
 * @param {Identity} opts.senderIdentity - Sender's Identity (supplies the
 *   prelude public key).
 * @param {Uint8Array} opts.payload - Raw application payload.
 * @param {number|null} [opts.stampCost=null] - rfed PoW cost. `null` or `0`
 * The v3 post is the inner blob alone (§4.2), and the stamp is a separate
 * `/channel/publish` field (§4.2), so the wrapper carries no stamp.
 * @returns {Promise<{ channelHash: Uint8Array, innerBlob: Uint8Array }>}
 */
export async function wrapRawChannelMessage({
  channelIdentity,
  senderIdentity,
  payload,
}) {
  const channelHash = channelIdentity.identityHash;
  const senderPub = await senderIdentity.getPublicKey();
  const plaintext = concatBytes(MAGIC_RTID, senderPub, payload);
  const innerBlob = await channelIdentity.encrypt(plaintext);

  return { channelHash, innerBlob };
}

/**
 * Decrypts and reconstructs an LXMF message from a channel `inner_blob`.
 *
 * Inverse of {@link wrapChannelMessage}: EC-decrypts with the channel identity,
 * verifies the RTID magic, extracts the embedded sender public key, and feeds
 * the reconstructed LXMF wire block to `Message.deserialize`. The sender
 * identity is cached via the transport's instance-scoped cache (work doc #37)
 * so subsequent messages from the same sender validate without the prelude.
 *
 * The prelude key is **bound** to the message before anything is remembered:
 * the key's own `lxmf.delivery` destination hash must equal the `source_hash`
 * taken verbatim from the LXMF tail, or the post is rejected and nothing is
 * cached (RFed/SPEC.md "Key binding". Without this check, anyone who knows the
 * channel name could overwrite a contact's cached key). The returned
 * `signatureValid` is then the integrity check of the accepted post: a forged
 * `sender_identity_pub` produces a signature mismatch.
 *
 * @param {Object} opts
 * @param {Uint8Array} opts.innerBlob - EC-encrypted channel message (no
 *   channel-hash prefix, no stamp).
 * @param {Identity} opts.channelIdentity - Channel's derived Identity (holds
 *   the private key used to EC-decrypt).
 * @param {Uint8Array} opts.channelDeliveryHash - Channel's `lxmf.delivery`
 *   destination hash (prepended to the LXMF tail before deserialisation).
 * @param {import("@reticulum/core").Reticulum} opts.rns - Reticulum instance
 *   whose transport caches the sender identity (work doc #37: there is no
 *   class-level shared cache anymore).
 * @returns {Promise<{ message: Message, senderPub: Uint8Array,
 *   senderIdentity: Identity, sourceHash: Uint8Array, signatureValid: boolean }>}
 * @throws {Error} when decryption fails, the magic is absent, or the LXMF tail
 *   cannot be parsed.
 */
export async function unwrapChannelMessage({
  innerBlob,
  channelIdentity,
  channelDeliveryHash,
  rns,
}) {
  const plaintext = await channelIdentity.decrypt(innerBlob);
  if (!plaintext) {
    throw new Error("rfed inner_blob EC-decryption failed (wrong channel?)");
  }
  if (plaintext.length < PRELUDE_LENGTH + HASH_LENGTH) {
    throw new Error(
      `rfed prelude plaintext too short: ${plaintext.length} bytes`,
    );
  }

  // Verify magic — receivers MUST refuse blobs without "RTID".
  for (let i = 0; i < MAGIC_LENGTH; i++) {
    if (plaintext[i] !== MAGIC_RTID[i]) {
      throw new Error(
        `rfed prelude magic mismatch: expected "RTID", got 0x${plaintext[i].toString(16)} at offset ${i}`,
      );
    }
  }

  const senderPub = plaintext.subarray(MAGIC_LENGTH, PRELUDE_LENGTH);
  const lxmfTail = plaintext.subarray(PRELUDE_LENGTH);

  // Reconstruct the canonical LXMF block: dest_hash(16) ‖ source ‖ sig ‖ payload.
  const fullWire = concatBytes(channelDeliveryHash, lxmfTail);
  const message = await Message.deserialize(fullWire, channelDeliveryHash);

  const senderIdentity = await Identity.fromPublicKey(senderPub);

  // Key binding (MUST, before remembering): the prelude key's own
  // `lxmf.delivery` destination hash must equal the `source_hash` claimed in
  // the LXMF tail. On mismatch reject the post and remember nothing.
  const senderDeliveryHash = await deliveryHashFor(senderIdentity);
  if (!bytesEqual(senderDeliveryHash, message.sourceHash)) {
    throw new Error(
      "rfed prelude key binding failed: sender's lxmf.delivery hash does not match the LXMF source_hash",
    );
  }

  // Cache the sender identity so future messages validate without the prelude.
  // `source_hash` is the lxmf.delivery destination hash; the public key is the
  // prelude's embedded sender pub. packetHash uses the message id as a stable
  // marker (it is metadata only).
  try {
    await rns.transport.rememberIdentity(
      message.messageId ?? message.sourceHash,
      message.sourceHash,
      senderPub,
      null,
    );
  } catch {
    // Caching is a best-effort optimisation; decode must still succeed without it.
  }

  const signatureValid = await message.verifySignature(senderIdentity);

  return {
    message,
    senderPub: new Uint8Array(senderPub),
    senderIdentity,
    sourceHash: message.sourceHash,
    signatureValid,
  };
}

/**
 * Decrypts a raw (non-LXMF) channel `inner_blob` and extracts the payload.
 *
 * Inverse of {@link wrapRawChannelMessage}: EC-decrypts with the channel
 * identity, verifies the RTID magic, extracts the embedded sender public key,
 * and returns the remaining bytes as the application payload. The sender
 * identity is derived from the prelude public key.
 *
 * The channel EC gate is the authorization check: only a subscriber holding
 * the channel private key can produce an `inner_blob` that decrypts to a valid
 * RTID prelude. Integrity of the payload itself is the application's
 * responsibility (for example verify an embedded signature), and rfed does not inspect
 * it.
 *
 * @param {Object} opts
 * @param {Uint8Array} opts.innerBlob - EC-encrypted channel message (no
 *   channel-hash prefix, no stamp).
 * @param {Identity} opts.channelIdentity - Channel's derived Identity (holds
 *   the private key used to EC-decrypt).
 * @returns {Promise<{ payload: Uint8Array, senderPub: Uint8Array,
 *   senderIdentity: Identity }>}
 * @throws {Error} when decryption fails or the RTID magic is absent.
 */
export async function unwrapRawChannelMessage({ innerBlob, channelIdentity }) {
  const plaintext = await channelIdentity.decrypt(innerBlob);
  if (!plaintext) {
    throw new Error("rfed inner_blob EC-decryption failed (wrong channel?)");
  }
  if (plaintext.length < PRELUDE_LENGTH) {
    throw new Error(`rfed raw prelude too short: ${plaintext.length} bytes`);
  }

  // Verify magic — receivers MUST refuse blobs without "RTID".
  for (let i = 0; i < MAGIC_LENGTH; i++) {
    if (plaintext[i] !== MAGIC_RTID[i]) {
      throw new Error(
        `rfed prelude magic mismatch: expected "RTID", got 0x${plaintext[i].toString(16)} at offset ${i}`,
      );
    }
  }

  const senderPub = plaintext.subarray(MAGIC_LENGTH, PRELUDE_LENGTH);
  const payload = plaintext.subarray(PRELUDE_LENGTH);
  const senderIdentity = await Identity.fromPublicKey(senderPub);

  return {
    payload: new Uint8Array(payload),
    senderPub: new Uint8Array(senderPub),
    senderIdentity,
  };
}
