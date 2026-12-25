/**
 * @module @reticulum/lxmf/src/constants.js
 * @description LXMF field constants, audio modes, renderers, and related
 *   specifiers. Mirrors `LXMF/LXMF.py` (verified against LXMF 1.0.1).
 */

/**
 * Application name for the LXMF delivery destination.
 */
export const APP_NAME = "lxmf";

// --- Delivery methods ---
/** Delivery via a single opportunistic encrypted packet (§5.1). */
export const DeliveryMethod = Object.freeze({
  OPPORTUNISTIC: 0x01,
  DIRECT: 0x02,
  PROPAGATED: 0x03,
  PAPER: 0x05,
});

// --- Paper message (QR / URI) delivery geometry ---
/** URI scheme prefixing URL-safe base64 paper messages (`as_uri`). */
export const URI_SCHEMA = "lxm";
/** Max raw byte capacity of an L-level QR code (qrcode lib, ERROR_CORRECT_L). */
export const QR_MAX_STORAGE = 2953;
/** Length of the `"lxm://"` URI prefix. */
const URI_PREFIX_LEN = URI_SCHEMA.length + "://".length;
/**
 * Maximum size (bytes) of a paper message's encrypted payload. Derived from the
 * 6-bits-per-base64-char QR capacity minus the `lxm://` scheme prefix,
 * matching the Python reference.
 */
export const PAPER_MDU = Math.floor(
  ((QR_MAX_STORAGE - URI_PREFIX_LEN) * 6) / 8,
);

// --- Propagation request paths ---
/** Node-to-node sync offer (peer mesh). Client→node submit uses a Resource. */
export const OFFER_REQUEST_PATH = "/offer";
/** Client↔node message download: list, fetch, and purge-ack. */
export const MESSAGE_GET_PATH = "/get";

/**
 * TTL (seconds) for sync-dedup caches (processed transient ids, the
 * propagation node's locally-processed/delivered sets), matching the Python
 * reference's cleanup (`MESSAGE_EXPIRY * 6.0` with `MESSAGE_EXPIRY = 30`
 * days). Entries past the TTL can no longer collide with a live message.
 */
export const PROCESSED_TID_TTL_SECS = 30 * 24 * 60 * 60 * 6;

/**
 * Minimum interval (seconds) between lazy in-line prunes of the sync-dedup
 * caches. Embedders that never run a maintenance tick still get bounded
 * growth: the caches prune themselves at most this often on the ingest path.
 */
export const PROCESSED_PRUNE_INTERVAL_SECS = 300;

/**
 * Upper bound (ms) for waiting on an outbound propagation Resource transfer
 * (submit, peer-mesh sync). The JS Resource has no sender-side watchdog, so
 * without this a stalled receiver (a link kept ACTIVE by keepalive pongs
 * while its application never pulls parts) would hold the transfer buffers
 * and the link forever.
 */
export const RESOURCE_TRANSFER_TIMEOUT_MS = 60_000;

// --- Propagation limits & costs in KB ---
/** Per-transfer propagation limit (KB). */
export const PROPAGATION_LIMIT = 256;
/** Per-sync propagation limit (KB). */
export const SYNC_LIMIT = 10240;
/** Per-delivery-transfer limit (KB) for direct/link downloads. */
export const DELIVERY_LIMIT = 1000;
/** Minimum propagation cost (KB) for accepting a message onto a node. */
export const PROPAGATION_COST_MIN = 13;
/** Standard propagation cost (KB) for a message transfer. */
export const PROPAGATION_COST = 16;
/** Flexible propagation cost (KB), adjusted by back-pressure. */
export const PROPAGATION_COST_FLEX = 3;
/** Per-peer peering cost (KB) for sync transfers. */
export const PEERING_COST = 18;
/** Maximum peering cost (KB). A peer exceeding this is dropped. */
export const MAX_PEERING_COST = 26;

/** Sync strategy: sync only when explicitly requested (LXMPeer.STRATEGY_LAZY). */
export const SYNC_STRATEGY_LAZY = 0x01;
/** Sync strategy: keep syncing until the peer is up to date (default). */
export const SYNC_STRATEGY_PERSISTENT = 0x02;
/** Default peer sync strategy (`LXMPeer.DEFAULT_SYNC_STRATEGY`). */
export const DEFAULT_SYNC_STRATEGY = SYNC_STRATEGY_PERSISTENT;

// --- Peer error codes returned from propagation request handlers ---
/** Peer error: the requesting identity was not supplied. */
export const PEER_ERROR_NO_IDENTITY = 0xf0;
/** Peer error: the requesting identity has no access to the node. */
export const PEER_ERROR_NO_ACCESS = 0xf1;
/** Peer error: the supplied identity key is invalid. */
export const PEER_ERROR_INVALID_KEY = 0xf3;
/** Peer error: the submitted message data is invalid. */
export const PEER_ERROR_INVALID_DATA = 0xf4;
/** Peer error: the supplied stamp is invalid or insufficient. */
export const PEER_ERROR_INVALID_STAMP = 0xf5;
/** Peer error: the requester is being rate-limited / throttled. */
export const PEER_ERROR_THROTTLED = 0xf6;

/**
 * Default cap on concurrent inbound peer-sync transfers the propagation node
 * accepts before replying `ERROR_THROTTLED` (Python `LXMRouter
 * .MAX_INBOUND_SYNCS`). This is the node-side admission control that bounds
 * how much ingest work (and buffer) the node carries at once. The throttled
 * peer postpones its next sync by {@link PN_STAMP_THROTTLE_SECS}.
 */
export const MAX_INBOUND_SYNCS = 3;

/**
 * Cumulative backoff step (seconds) added to a peered node's next sync
 * attempt each time a sync is attempted, reset when the sync link becomes
 * ready (Python `LXMPeer.SYNC_BACKOFF_STEP`). A failing or unreachable peer
 * is re-attempted at growing intervals instead of every sync pass.
 */
export const SYNC_BACKOFF_STEP_SECS = 12 * 60;

/**
 * How long (seconds) a peer told us `ERROR_THROTTLED` (or that we throttled
 * for invalid stamps, server-side) before the next sync attempt (Python
 * `LXMRouter.PN_STAMP_THROTTLE`).
 */
export const PN_STAMP_THROTTLE_SECS = 180;

/** Maximum peered propagation nodes kept (Python `LXMRouter.MAX_PEERS`). */
export const MAX_PEERS = 20;
/** Maximum announce hop count a node is auto-peered at (Python
 * `LXMRouter.AUTOPEER_MAXDEPTH`). */
export const AUTOPEER_MAXDEPTH = 4;
/** Headroom (fraction of maxPeers) peer rotation restores when at cap
 * (Python `LXMRouter.ROTATION_HEADROOM_PCT`). */
export const ROTATION_HEADROOM_PCT = 10;
/** Acceptance rate (outgoing/offered) below which a peer is rotatable
 * (Python `LXMRouter.ROTATION_AR_MAX`). */
export const ROTATION_AR_MAX = 0.5;
/** Seconds since a peer was last heard before it is culled as unreachable
 * (Python `LXMPeer.MAX_UNREACHABLE`, 14 days). */
export const PEER_MAX_UNREACHABLE_SECS = 14 * 24 * 60 * 60;

// --- Propagation transfer states (LXMRouter.py PR_*) ---
/** Lifecycle states of a propagation transfer (`LXMRouter.py` `PR_*`). */
export const TransferState = Object.freeze({
  IDLE: 0x00,
  PATH_REQUESTED: 0x01,
  LINK_ESTABLISHING: 0x02,
  LINK_ESTABLISHED: 0x03,
  REQUEST_SENT: 0x04,
  RECEIVING: 0x05,
  COMPLETE: 0x07,
  LINK_FAILED: 0xf1,
});
/** Sentinel for `request_messages_from_propagation_node`: fetch everything. */
export const ALL_MESSAGES = 0x00;

// --- LXMF message geometry ---
/** Fixed overhead of a packed LXMF message (dest+src+signature). */
export const LXMF_OVERHEAD = 112;
/** Size of a proof-of-work stamp appended to the payload. */
export const STAMP_SIZE = 32;

// --- Top-level `fields` dict keys (§5.9.1) ---
/** A list of further LXMF messages embedded inside this one. */
export const FIELD_EMBEDDED_LXMS = 0x01;
/** A single telemetry snapshot. */
export const FIELD_TELEMETRY = 0x02;
/** A list of telemetry snapshots (history flush). */
export const FIELD_TELEMETRY_STREAM = 0x03;
/** Sender-supplied avatar / appearance hint. */
export const FIELD_ICON_APPEARANCE = 0x04;
/** A list of attached files (§5.9.7). */
export const FIELD_FILE_ATTACHMENTS = 0x05;
/** Single embedded image: `[extension, image_bytes]` (§5.9.2). */
export const FIELD_IMAGE = 0x06;
/** Single embedded audio clip: `[mode_byte, audio_bytes]` (§5.9.3). */
export const FIELD_AUDIO = 0x07;
/** Conversation thread ID (links related messages). */
export const FIELD_THREAD = 0x08;
/** List of commands the sender requests the receiver execute. */
export const FIELD_COMMANDS = 0x09;
/** List of results for commands previously requested. */
export const FIELD_RESULTS = 0x0a;
/** Group / channel association metadata. */
export const FIELD_GROUP = 0x0b;
/** Stamp ticket grant: `[expires_unix_seconds, ticket_bytes]` (§5.7). */
export const FIELD_TICKET = 0x0c;
/** Event-style payload (alert, state change). */
export const FIELD_EVENT = 0x0d;
/** Reticulum Node Registry references. */
export const FIELD_RNR_REFS = 0x0e;
/** Renderer hint for the message content body (§5.9.4). */
export const FIELD_RENDERER = 0x0f;
/** Raw 32-byte LXMessage.hash being replied to (§5.9.9). */
export const FIELD_REPLY_TO = 0x30;
/** Optional UTF-8 quoted content bytes (§5.9.9). */
export const FIELD_REPLY_QUOTE = 0x31;
/** Reaction dict (§5.9.8). */
export const FIELD_REACTION = 0x40;
/** Comment dict containing `COMMENT_FOR`. */
export const FIELD_COMMENT = 0x41;
/** Continuation dict containing `CONTINUATION_OF`. */
export const FIELD_CONTINUATION = 0x42;
/** App-defined type identifier accompanying FIELD_CUSTOM_DATA. */
export const FIELD_CUSTOM_TYPE = 0xfb;
/** App-defined opaque data, with the meaning given by FIELD_CUSTOM_TYPE. */
export const FIELD_CUSTOM_DATA = 0xfc;
/** App-defined metadata alongside FIELD_CUSTOM_DATA. */
export const FIELD_CUSTOM_META = 0xfd;
/** Development or unstructured payload, not for production. */
export const FIELD_NON_SPECIFIC = 0xfe;
/** Debug payload, not for production. */
export const FIELD_DEBUG = 0xff;

// --- Audio modes for FIELD_AUDIO (§5.9.3) ---
// Codec2 Audio Modes
/** Codec2 450PWB audio mode. */
export const AM_CODEC2_450PWB = 0x01;
/** Codec2 450 audio mode. */
export const AM_CODEC2_450 = 0x02;
/** Codec2 700C audio mode. */
export const AM_CODEC2_700C = 0x03;
/** Codec2 1200 audio mode. */
export const AM_CODEC2_1200 = 0x04;
/** Codec2 1300 audio mode. */
export const AM_CODEC2_1300 = 0x05;
/** Codec2 1400 audio mode. */
export const AM_CODEC2_1400 = 0x06;
/** Codec2 1600 audio mode. */
export const AM_CODEC2_1600 = 0x07;
/** Codec2 2400 audio mode. */
export const AM_CODEC2_2400 = 0x08;
/** Codec2 3200 audio mode. */
export const AM_CODEC2_3200 = 0x09;
// Opus Audio Modes
/** Opus OGG audio mode. */
export const AM_OPUS_OGG = 0x10;
/** Opus low-bandwidth audio mode. */
export const AM_OPUS_LBW = 0x11;
/** Opus medium-bandwidth audio mode. */
export const AM_OPUS_MBW = 0x12;
/** Opus push-to-talk audio mode. */
export const AM_OPUS_PTT = 0x13;
/** Opus real-time half-duplex audio mode. */
export const AM_OPUS_RT_HDX = 0x14;
/** Opus real-time full-duplex audio mode. */
export const AM_OPUS_RT_FDX = 0x15;
/** Opus standard audio mode. */
export const AM_OPUS_STANDARD = 0x16;
/** Opus high-quality audio mode. */
export const AM_OPUS_HQ = 0x17;
/** Opus broadcast audio mode. */
export const AM_OPUS_BROADCAST = 0x18;
/** Opus lossless audio mode. */
export const AM_OPUS_LOSSLESS = 0x19;
/** Custom audio mode. The client must inspect the data to determine the codec. */
export const AM_CUSTOM = 0xff;

// --- Message renderer specifications for FIELD_RENDERER (§5.9.4) ---
/** Plain text, with no formatting. */
export const RENDERER_PLAIN = 0x00;
/** NomadNet Micron markup. */
export const RENDERER_MICRON = 0x01;
/** CommonMark / GitHub-flavored Markdown. */
export const RENDERER_MARKDOWN = 0x02;
/** BBCode-style tags. */
export const RENDERER_BBCODE = 0x03;

// --- Reaction dict indices (value of FIELD_REACTION, §5.9.8) ---
/** Bytes: the full LXMessage.hash the reaction targets. */
export const REACTION_TO = 0x00;
/** Bytes: the reaction content in UTF-8 encoding. */
export const REACTION_CONTENT = 0x01;

// --- Comment dict indices (value of FIELD_COMMENT) ---
/** Bytes: the full LXMessage.hash the comment is for. */
export const COMMENT_FOR = 0x00;

// --- Continuation dict indices (value of FIELD_CONTINUATION) ---
/** Bytes: the full LXMessage.hash this message continues. */
export const CONTINUATION_OF = 0x00;

// --- Propagation-node metadata keys (§5.9.5, LXMF 1.3.0 wire contract) ---
/** Implementing-software version, msgpack `str` (LXMF 1.3.0: required key). */
export const PN_META_VERSION = 0x00;
/** Operator-supplied node name. */
export const PN_META_NAME = 0x01;
/** Sync tier in the propagation mesh. */
export const PN_META_SYNC_STRATUM = 0x02;
/** Operator-imposed sync throttle. */
export const PN_META_SYNC_THROTTLE = 0x03;
/** Auth requirement (open / restricted / private). */
export const PN_META_AUTH_BAND = 0x04;
/** Utilization back-pressure hint. */
export const PN_META_UTIL_PRESSURE = 0x05;
/** Operator-defined extensions. */
export const PN_META_CUSTOM = 0xff;
/** Implementing-software name, msgpack `str` (LXMF 1.3.0: required key). */
export const PN_META_IMPL_NAME = 0xfe;

// --- Implementation identity (advertised in propagation-node announce metadata) ---
/** Name of the software implementation behind this LXMF stack. */
export const LXMF_IMPL_NAME = "reticulum-js";
/** Version of the software implementation. Kept in sync with the package version by test. */
export const LXMF_IMPL_VERSION = "0.11.0";

// --- Functionality signalling keys (§5.9.6) ---
/** Sender supports compressed message bodies. */
export const SF_COMPRESSION = 0x00;
