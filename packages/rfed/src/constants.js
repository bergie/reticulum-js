/**
 * @file constants.js
 * @description rfed v3 wire-format and policy constants.
 *
 * Mirrors the RFed standard (`RFed/spec/RFed.md`, version 3, the standard of
 * the new-version node). Values are protocol-invariant: a change silently
 * breaks interoperability with the upstream Python node, so every number here
 * carries its spec section.
 */

/** rfed app namespace shared by the node, device and bridge destinations. */
export const APP_NAME = "rfed";

/** The node's one RFed address, "heavy link for heavy use" (§2). */
export const NODE_LINK_NAME = "rfed.link";
/** The device's wake address aspect, under the device's alias identity (§6.2). */
export const DEVICE_NOTIFY_NAME = "rfed.notify";
/** The push bridge's one address (§6.4). */
export const PUSH_BRIDGE_NAME = "rfed.push";
/** The device's LXMF delivery address aspect (the Device Address, §1). */
export const LXMF_DELIVERY_NAME = "lxmf.delivery";

/** Protocol version announced by a node of this standard (§2). */
export const PROTOCOL_VERSION = 3;

// ── Request paths ─────────────────────────────────────────────────────────

/** `/hello`: the one request that opens a device's session (§3.2). */
export const PATH_HELLO = "/hello";
export const PATH_CHANNEL_SUBSCRIBE = "/channel/subscribe";
export const PATH_CHANNEL_UNSUBSCRIBE = "/channel/unsubscribe";
export const PATH_CHANNEL_PUBLISH = "/channel/publish";
export const PATH_CHANNEL_PULL = "/channel/pull";
export const PATH_DISTRO_REGISTER = "/distro/register";
export const PATH_DISTRO_UNREGISTER = "/distro/unregister";
export const PATH_DISTRO_ANNOUNCE = "/distro/announce";
export const PATH_DISTRO_PULL = "/distro/pull";
export const PATH_DISTRO_SYNC = "/distro/sync";
export const PATH_NOTIFY_REGISTER = "/notify/register";
export const PATH_NOTIFY_UNREGISTER = "/notify/unregister";
export const PATH_PROPAGATION_UPLOAD = "/propagation/upload";
export const PATH_PROPAGATION_GET = "/propagation/get";
export const PATH_BACKUP = "/backup";
/** Forget me: ends every registration at the node (§3.6). */
export const PATH_FORGET = "/forget";
/** Node → device pushes on the device's link (§3.3). */
export const PATH_CHANNEL_DELIVERY = "/channel/delivery";
export const PATH_LXMF_DELIVERY = "/lxmf/delivery";
/** Node → node sync (§9). */
export const PATH_NODE_OFFER = "/node/offer";
/** Bridge `/register` + `/unregister` (§6.4). */
export const PATH_BRIDGE_REGISTER = "/register";
export const PATH_BRIDGE_UNREGISTER = "/unregister";

// ── Refusal reasons (§3.3) ────────────────────────────────────────────────

export const REFUSAL_NO_IDENTITY = "no_identity";
export const REFUSAL_NO_HELLO = "no_hello";
export const REFUSAL_INVALID = "invalid";
export const REFUSAL_FAILED = "failed";
export const REFUSAL_STAMP_INVALID = "stamp_invalid";
export const REFUSAL_TOO_LARGE = "too_large";
export const REFUSAL_IS_DISTRO = "is_distro";
export const REFUSAL_NOT_REGISTERED = "not_registered";
export const REFUSAL_BAD_SIGNATURE = "bad_signature";
export const REFUSAL_NOT_ALLOWED = "not_allowed";
export const REFUSAL_TOO_MANY = "too_many";
export const REFUSAL_NO_BACKUP = "no_backup";

// ── Distro Sync mark (§5.5) ───────────────────────────────────────────────

/** The 16 ASCII bytes marking a Distro Sync message (`mark`, §5.5). */
export const DISTRO_SYNC_MARK = new TextEncoder().encode("rfed.distro.sync");

// ── Channel codec (between clients) ───────────────────────────────────────

/**
 * The 4-byte ASCII magic that prefixes the RTID source-identity prelude inside
 * the channel EC envelope. It is between-clients framing, and posts are opaque `bin` to
 * the node (§4.2).
 */
export const MAGIC_RTID = new Uint8Array([0x52, 0x54, 0x49, 0x44]); // "RTID"

/** Length of the RTID magic prelude. */
export const MAGIC_LENGTH = 4;

// ── Sizes ─────────────────────────────────────────────────────────────────

/** A 16-byte Reticulum destination hash (§1 conventions). */
export const HASH_LENGTH = 16;
/** A 64-byte Reticulum public key bundle (§1 conventions). */
export const PUBLIC_KEY_LENGTH = 64;
/** Size of an LXMF proof-of-work stamp. */
export const STAMP_SIZE = 32;
/** Stamp expansion rounds for a channel post (§4.2). */
export const STAMP_EXPAND_ROUNDS = 16;

// ── Limits (§10) ──────────────────────────────────────────────────────────

/** Largest post a node accepts (§4.2, §10). */
export const POST_MAX_BYTES = 1_000_000;
/** The most bytes one pull page carries, counted as msgpack packs them (§3.5). */
export const PULL_PAGE_BYTES = 1_048_511;
/** Most relays one device may register (§10). */
export const RELAY_LIMIT = 4;
/** Most wakes a node has on their way to one device (§6.1, item 27). */
export const WAKES_IN_FLIGHT = 2;
/** Distro Sync wakes at 64 waiting messages of the Distro (§5.5). */
export const DISTRO_SYNC_WAKE_COUNT = 64;
/** Or when the whole queue is three-quarters full (§5.5). */
export const QUEUE_FULL_FRACTION = 0.75;
/** Node peer sync: the most one hand-over carries (§9.2, with megabyte = 1e6 bytes). */
export const HANDOVER_MAX_BYTES = 100_000_000;
/** Node peer sync: the hour's budget for all peers together (§9.2). */
export const HANDOVER_HOURLY_BYTES = 1000_000_000;
/** Bytes a node remembers every stored item's id for (§10). */
export const ID_MEMORY_SECS = 180 * 24 * 3600;
/** The 100 MB hand-over cap's internal cap on queued pushes (not spec) */

// ── Expiry (§10) ──────────────────────────────────────────────────────────

/** A subscription lives 30 days after the device's last hello. */
export const SUBSCRIPTION_EXPIRY_SECS = 30 * 24 * 3600;
/** A Distro registration and a relay live one year (365 days) after it. */
export const YEAR_EXPIRY_SECS = 365 * 24 * 3600;
/** A queue entry lives 7 days. */
export const QUEUE_ENTRY_EXPIRY_SECS = 7 * 24 * 3600;
/** A stored post or Distro message lives 30 days. */
export const ITEM_TTL_SECS = 30 * 24 * 3600;
/** A push token at a bridge lives one year after its last `/register`. */
export const PUSH_TOKEN_TTL_SECS = 365 * 24 * 3600;
/** Seconds between a node's announces of its link address (§2). */
export const ANNOUNCE_INTERVAL_SECS = 6 * 3600;

// ── Default tier policy (§10) ─────────────────────────────────────────────

/** Default-tier stamp cost: 0 asks no stamp until the operator sets one. */
export const DEFAULT_STAMP_COST = 0;
/** Default-tier downward cost tolerance. */
export const DEFAULT_STAMP_FLEXIBILITY = 3;
/** VIP-tier downward cost tolerance. */
export const VIP_STAMP_FLEXIBILITY = 2;
/** Default-tier deferred queue entries. */
export const DEFAULT_QUEUE_LIMIT = 256;
/** VIP-tier deferred queue entries. */
export const VIP_QUEUE_LIMIT = 1024;
/** Pull-page item cap (both tiers). */
export const DEFAULT_PULL_BATCH_LIMIT = 25;
/** Whole-queue cap across all devices (§10). */
export const GLOBAL_QUEUE_LIMIT = 4096;
/** Default storage for posts and Distro messages (§10, with megabyte = 1e6). */
export const DEFAULT_STORAGE_LIMIT_BYTES = 2000_000_000;

/**
 * A device's tier policy as the node resolves it per request (§10).
 * @typedef {Object} TierPolicy
 * @property {number} stampCost - The tier's cost of a post (0 asks none).
 * @property {number} stampFlexibility - How far below the cost a stamp may fall.
 * @property {number} deferredQueueLimit - The device's queue entries.
 * @property {number} deferredPullBatchLimit - The items in one pull page.
 * @property {boolean} allowSubscription - Whether it may subscribe to channels.
 * @property {boolean} allowNotifyRegistration - Whether it may register relays.
 */

/** Per-device tier policy resolved by the node for each request (§10). */
export const DEFAULT_TIER_POLICY = Object.freeze({
  stampCost: DEFAULT_STAMP_COST,
  stampFlexibility: DEFAULT_STAMP_FLEXIBILITY,
  deferredQueueLimit: DEFAULT_QUEUE_LIMIT,
  deferredPullBatchLimit: DEFAULT_PULL_BATCH_LIMIT,
  allowSubscription: true,
  allowNotifyRegistration: true,
});

export const VIP_TIER_POLICY = Object.freeze({
  stampCost: DEFAULT_STAMP_COST,
  stampFlexibility: VIP_STAMP_FLEXIBILITY,
  deferredQueueLimit: VIP_QUEUE_LIMIT,
  deferredPullBatchLimit: DEFAULT_PULL_BATCH_LIMIT,
  allowSubscription: true,
  allowNotifyRegistration: true,
});
