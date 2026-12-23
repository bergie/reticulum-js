/**
 * @file msgpack.js
 * @description A minimal, zero-dependency MessagePack encoder/decoder.
 * Optimized for Reticulum RNS and LXMF requirements.
 */

/**
 * Maximum nesting depth for decoded arrays/maps. msgpack payloads in this
 * protocol are small and shallow by design, so a hand-rolled recursive-descent
 * decoder must cap the recursion to avoid stack exhaustion on a tiny but
 * deeply-nested malicious payload (for example thousands of nested single-element
 * fixarrays). 128 comfortably exceeds any legitimate structure.
 */
const MAX_DEPTH = 128;

/**
 * Minimal, zero-dependency MessagePack encoder/decoder optimized for the
 * subset of types used by RNS and LXMF.
 */
export class MicroMsgPack {
  /**
   * Encodes a JavaScript value into a MessagePack Uint8Array.
   * @param {any} value
   * @returns {Uint8Array}
   */
  static encode(value) {
    /** @type {number[]} */
    const bytes = [];
    MicroMsgPack._encodeValue(value, bytes);
    return new Uint8Array(bytes);
  }

  /**
   * Encodes a number as a MessagePack float64.
   * @param {number} value
   * @returns {Uint8Array}
   */
  static encodeFloat64(value) {
    /** @type {number[]} */
    const bytes = [];
    MicroMsgPack._encodeFloat64(value, bytes);
    return new Uint8Array(bytes);
  }

  /**
   * Decodes a MessagePack Uint8Array into a JavaScript value.
   * @param {Uint8Array} uint8array
   * @returns {any}
   */
  static decode(uint8array) {
    const state = {
      view: new DataView(
        uint8array.buffer,
        uint8array.byteOffset,
        uint8array.byteLength,
      ),
      offset: 0,
    };
    return MicroMsgPack._decodeValue(state);
  }

  // --- ENCODER ---

  /**
   * @param {any} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeValue(value, bytes) {
    if (value === null || value === undefined) {
      bytes.push(0xc0); // nil
    } else if (typeof value === "boolean") {
      bytes.push(value ? 0xc3 : 0xc2); // true / false
    } else if (typeof value === "number") {
      MicroMsgPack._encodeNumber(value, bytes);
    } else if (typeof value === "bigint") {
      MicroMsgPack._encodeBigInt(value, bytes);
    } else if (typeof value === "string") {
      MicroMsgPack._encodeString(value, bytes);
    } else if (value instanceof Uint8Array) {
      MicroMsgPack._encodeBinary(value, bytes);
    } else if (Array.isArray(value)) {
      MicroMsgPack._encodeArray(value, bytes);
    } else if (value instanceof Map) {
      MicroMsgPack._encodeMap(value, bytes);
    } else if (typeof value === "object") {
      MicroMsgPack._encodeMap(value, bytes);
    } else {
      throw new Error(`Unsupported data type: ${typeof value}`);
    }
  }

  /**
   * @param {number} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeNumber(value, bytes) {
    if (Number.isInteger(value)) {
      if (value >= 0) {
        if (value <= 0x7f) {
          bytes.push(value); // positive fixint
        } else if (value <= 0xff) {
          bytes.push(0xcc, value); // uint 8
        } else if (value <= 0xffff) {
          bytes.push(0xcd, (value >> 8) & 0xff, value & 0xff); // uint 16
        } else if (value <= 0xffffffff) {
          bytes.push(
            0xce,
            (value >> 24) & 0xff,
            (value >> 16) & 0xff,
            (value >> 8) & 0xff,
            value & 0xff,
          ); // uint 32
        } else if (value <= Number.MAX_SAFE_INTEGER) {
          MicroMsgPack._encodeUint64(value, bytes); // uint 64
        } else {
          // Beyond 2^53 a JS Number cannot represent every uint64 exactly;
          // float64 is the lossless-available representation for the magnitude.
          MicroMsgPack._encodeFloat64(value, bytes);
        }
      } else {
        if (value >= -0x20) {
          bytes.push(0xe0 | (value + 0x20)); // negative fixint
        } else if (value >= -0x80) {
          bytes.push(0xd0, value & 0xff); // int 8
        } else if (value >= -0x8000) {
          bytes.push(0xd1, (value >> 8) & 0xff, value & 0xff); // int 16
        } else if (value >= -0x80000000) {
          bytes.push(
            0xd2,
            (value >> 24) & 0xff,
            (value >> 16) & 0xff,
            (value >> 8) & 0xff,
            value & 0xff,
          ); // int 32
        } else if (value >= -Number.MAX_SAFE_INTEGER) {
          MicroMsgPack._encodeInt64(value, bytes); // int 64
        } else {
          MicroMsgPack._encodeFloat64(value, bytes);
        }
      }
    } else {
      MicroMsgPack._encodeFloat64(value, bytes);
    }
  }

  /**
   * @param {number} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeFloat64(value, bytes) {
    bytes.push(0xcb); // float 64
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setFloat64(0, value, false); // Big-Endian
    bytes.push(...new Uint8Array(buffer));
  }

  /**
   * Encodes a BigInt as a big-endian 64-bit integer. Non-negative values use
   * uint64 (0xcf), and negative values use int64 (0xd3). Throws a RangeError when
   * the magnitude does not fit in 64 bits, since MessagePack has no wider
   * integer type.
   * @param {bigint} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeBigInt(value, bytes) {
    if (value >= 0n) {
      if (value > 0xffffffffffffffffn) {
        throw new RangeError(`BigInt ${value} exceeds uint64 range`);
      }
      bytes.push(0xcf); // uint 64
      const buffer = new ArrayBuffer(8);
      new DataView(buffer).setBigUint64(0, value, false); // big-endian
      bytes.push(...new Uint8Array(buffer));
    } else {
      if (value < -0x8000000000000000n) {
        throw new RangeError(`BigInt ${value} is below int64 range`);
      }
      bytes.push(0xd3); // int 64
      const buffer = new ArrayBuffer(8);
      new DataView(buffer).setBigInt64(0, value, false); // big-endian (two's complement)
      bytes.push(...new Uint8Array(buffer));
    }
  }

  /**
   * @param {number} value - positive integer ≤ Number.MAX_SAFE_INTEGER
   * @param {number[]} bytes
   * @private
   */
  static _encodeUint64(value, bytes) {
    bytes.push(0xcf); // uint 64
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setBigUint64(0, BigInt(value), false); // big-endian
    bytes.push(...new Uint8Array(buffer));
  }

  /**
   * @param {number} value - negative integer ≥ -Number.MAX_SAFE_INTEGER
   * @param {number[]} bytes
   * @private
   */
  static _encodeInt64(value, bytes) {
    bytes.push(0xd3); // int 64
    const buffer = new ArrayBuffer(8);
    new DataView(buffer).setBigInt64(0, BigInt(value), false); // big-endian (two's complement)
    bytes.push(...new Uint8Array(buffer));
  }

  /**
   * @param {string} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeString(value, bytes) {
    const utf8 = new TextEncoder().encode(value);
    const len = utf8.length;
    if (len <= 31) {
      bytes.push(0xa0 | len); // fixstr
    } else if (len <= 255) {
      bytes.push(0xd9, len); // str 8
    } else if (len <= 65535) {
      bytes.push(0xda, (len >> 8) & 0xff, len & 0xff); // str 16
    } else {
      bytes.push(
        0xdb,
        (len >> 24) & 0xff,
        (len >> 16) & 0xff,
        (len >> 8) & 0xff,
        len & 0xff,
      ); // str 32
    }
    pushChunked(bytes, utf8);
  }

  /**
   * @param {Uint8Array} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeBinary(value, bytes) {
    const len = value.length;
    if (len <= 255) {
      bytes.push(0xc4, len); // bin 8
    } else if (len <= 65535) {
      bytes.push(0xc5, (len >> 8) & 0xff, len & 0xff); // bin 16
    } else {
      bytes.push(
        0xc6,
        (len >> 24) & 0xff,
        (len >> 16) & 0xff,
        (len >> 8) & 0xff,
        len & 0xff,
      ); // bin 32
    }
    pushChunked(bytes, value);
  }

  /**
   * @param {any[]} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeArray(value, bytes) {
    const len = value.length;
    if (len <= 15) {
      bytes.push(0x90 | len); // fixarray
    } else if (len <= 65535) {
      bytes.push(0xdc, (len >> 8) & 0xff, len & 0xff); // array 16
    } else {
      bytes.push(
        0xdd,
        (len >> 24) & 0xff,
        (len >> 16) & 0xff,
        (len >> 8) & 0xff,
        len & 0xff,
      ); // array 32
    }
    for (const item of value) {
      MicroMsgPack._encodeValue(item, bytes);
    }
  }

  /**
   * @param {Object<string, any>} value
   * @param {number[]} bytes
   * @private
   */
  static _encodeMap(value, bytes) {
    let entries;
    if (value instanceof Map) {
      entries = Array.from(value.entries());
    } else {
      entries = Object.entries(value);
    }
    const len = entries.length;
    if (len <= 15) {
      bytes.push(0x80 | len); // fixmap
    } else if (len <= 65535) {
      bytes.push(0xde, (len >> 8) & 0xff, len & 0xff); // map 16
    } else {
      bytes.push(
        0xdf,
        (len >> 24) & 0xff,
        (len >> 16) & 0xff,
        (len >> 8) & 0xff,
        len & 0xff,
      ); // map 32
    }
    for (const [key, val] of entries) {
      MicroMsgPack._encodeValue(key, bytes);
      MicroMsgPack._encodeValue(val, bytes);
    }
  }

  // --- DECODER ---

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {any}
   * @private
   */
  static _decodeValue(state, depth = 0) {
    if (state.offset >= state.view.byteLength)
      throw new Error("Unexpected end of data");
    const byte = state.view.getUint8(state.offset++);

    // Positive FixInt
    if (byte <= 0x7f) return byte;

    // FixMap
    if (byte >= 0x80 && byte <= 0x8f)
      return MicroMsgPack._decodeMap(state, byte & 0x0f, depth + 1);

    // FixArray
    if (byte >= 0x90 && byte <= 0x9f)
      return MicroMsgPack._decodeArray(state, byte & 0x0f, depth + 1);

    // FixStr
    if (byte >= 0xa0 && byte <= 0xbf)
      return MicroMsgPack._decodeString(state, byte & 0x1f);

    // Negative FixInt
    if (byte >= 0xe0) return byte - 0x100;

    switch (byte) {
      case 0xc0:
        return null; // nil
      case 0xc2:
        return false; // false
      case 0xc3:
        return true; // true
      case 0xc4:
        return MicroMsgPack._decodeBinary(
          state,
          MicroMsgPack._readUint8(state),
        ); // bin 8
      case 0xc5:
        return MicroMsgPack._decodeBinary(
          state,
          MicroMsgPack._readUint16(state),
        ); // bin 16
      case 0xc6:
        return MicroMsgPack._decodeBinary(
          state,
          MicroMsgPack._readUint32(state),
        ); // bin 32
      case 0xcc:
        return MicroMsgPack._readUint8(state); // uint 8
      case 0xcd:
        return MicroMsgPack._readUint16(state); // uint 16
      case 0xce:
        return MicroMsgPack._readUint32(state); // uint 32
      case 0xcf:
        return MicroMsgPack._readUint64(state); // uint 64
      case 0xcb:
        return MicroMsgPack._readFloat64(state); // float 64
      case 0xd0:
        return MicroMsgPack._readInt8(state); // int 8
      case 0xd1:
        return MicroMsgPack._readInt16(state); // int 16
      case 0xd2:
        return MicroMsgPack._readInt32(state); // int 32
      case 0xd3:
        return MicroMsgPack._readInt64(state); // int 64
      case 0xd9:
        return MicroMsgPack._decodeString(
          state,
          MicroMsgPack._readUint8(state),
        ); // str 8
      case 0xda:
        return MicroMsgPack._decodeString(
          state,
          MicroMsgPack._readUint16(state),
        ); // str 16
      case 0xdb:
        return MicroMsgPack._decodeString(
          state,
          MicroMsgPack._readUint32(state),
        ); // str 32
      case 0xdc:
        return MicroMsgPack._decodeArray(
          state,
          MicroMsgPack._readUint16(state),
          depth + 1,
        ); // array 16
      case 0xdd:
        return MicroMsgPack._decodeArray(
          state,
          MicroMsgPack._readUint32(state),
          depth + 1,
        ); // array 32
      case 0xde:
        return MicroMsgPack._decodeMap(
          state,
          MicroMsgPack._readUint16(state),
          depth + 1,
        ); // map 16
      case 0xdf:
        return MicroMsgPack._decodeMap(
          state,
          MicroMsgPack._readUint32(state),
          depth + 1,
        ); // map 32
      default:
        throw new Error(
          `Unimplemented MessagePack byte: 0x${byte.toString(16)}`,
        );
    }
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readUint8(state) {
    return state.view.getUint8(state.offset++);
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readUint16(state) {
    const val = state.view.getUint16(state.offset, false);
    state.offset += 2;
    return val;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readUint32(state) {
    const val = state.view.getUint32(state.offset, false);
    state.offset += 4;
    return val;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readInt8(state) {
    const val = state.view.getInt8(state.offset);
    state.offset += 1;
    return val;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readInt16(state) {
    const val = state.view.getInt16(state.offset, false);
    state.offset += 2;
    return val;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readInt32(state) {
    const val = state.view.getInt32(state.offset, false);
    state.offset += 4;
    return val;
  }

  /**
   * Reads a big-endian unsigned 64-bit integer. Returns a JS Number when the
   * value is exactly representable (at most `Number.MAX_SAFE_INTEGER`), and otherwise
   * returns a BigInt so genuinely 64-bit values (for example packed HLC timestamps)
   * survive a round-trip without precision loss.
   * @param {{view: DataView, offset: number}} state
   * @returns {number|bigint}
   * @private
   */
  static _readUint64(state) {
    const val = state.view.getBigUint64(state.offset, false);
    state.offset += 8;
    return val <= Number.MAX_SAFE_INTEGER ? Number(val) : val;
  }

  /**
   * Reads a big-endian signed 64-bit integer. Same Number / BigInt selection
   * rule as {@link _readUint64}: a Number when within the safe-integer range,
   * otherwise a BigInt.
   * @param {{view: DataView, offset: number}} state
   * @returns {number|bigint}
   * @private
   */
  static _readInt64(state) {
    const val = state.view.getBigInt64(state.offset, false);
    state.offset += 8;
    return val >= Number.MIN_SAFE_INTEGER && val <= Number.MAX_SAFE_INTEGER
      ? Number(val)
      : val;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @returns {number}
   * @private
   */
  static _readFloat64(state) {
    const val = state.view.getFloat64(state.offset, false);
    state.offset += 8;
    return val;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @param {number} length
   * @returns {string}
   * @private
   */
  static _decodeString(state, length) {
    const bytes = new Uint8Array(
      state.view.buffer,
      state.view.byteOffset + state.offset,
      length,
    );
    state.offset += length;
    return new TextDecoder().decode(bytes);
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @param {number} length
   * @returns {Uint8Array}
   * @private
   */
  static _decodeBinary(state, length) {
    // Bounds-check before slicing: ArrayBuffer.slice() silently clamps an
    // out-of-range length (returning a truncated buffer) instead of throwing,
    // so a corrupt/malicious bin length would be handed back as a short,
    // silently-corrupted payload. _decodeString (which uses the typed-array
    // constructor) already throws on the same condition; match it here.
    const remaining = state.view.byteLength - state.offset;
    if (length < 0 || length > remaining) {
      throw new Error("MessagePack binary length exceeds available data");
    }
    const bytes = new Uint8Array(
      state.view.buffer.slice(
        state.view.byteOffset + state.offset,
        state.view.byteOffset + state.offset + length,
      ),
    );
    state.offset += length;
    return bytes;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @param {number} length
   * @returns {any[]}
   * @private
   */
  static _decodeArray(state, length, depth = 0) {
    if (depth > MAX_DEPTH) {
      throw new Error("MessagePack nesting depth exceeded");
    }
    const arr = new Array(length);
    for (let i = 0; i < length; i++) {
      arr[i] = MicroMsgPack._decodeValue(state, depth);
    }
    return arr;
  }

  /**
   * @param {{view: DataView, offset: number}} state
   * @param {number} length
   * @param {number} [depth=0]
   * @returns {Record<string, any>}
   * @private
   */
  static _decodeMap(state, length, depth = 0) {
    if (depth > MAX_DEPTH) {
      throw new Error("MessagePack nesting depth exceeded");
    }
    /** @type {Record<string, any>} */
    const map = {};
    for (let i = 0; i < length; i++) {
      const key = MicroMsgPack._decodeValue(state, depth);
      const value = MicroMsgPack._decodeValue(state, depth);
      // Guard against prototype-pollution: a msgpack key that decodes to the
      // string "__proto__" (or the inherited "constructor"/"prototype") would
      // otherwise reassign this object's prototype chain via the
      // Object.prototype __proto__ setter. Define them as plain own data
      // properties (which bypasses the setter) so the value is preserved
      // without hijacking inherited methods on the decoded object.
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        Object.defineProperty(map, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        map[key] = value;
      }
    }
    return map;
  }
}

/**
 * Appends a byte sequence to the encoder's output array in bounded chunks.
 * `bytes.push(...value)` overflows the call stack for multi-megabyte
 * payloads (spread arguments are limited), and large resources now encode
 * multi-MB msgpack values (§10.3 split request/response bodies).
 *
 * @param {number[]} bytes - Encoder output (numbers).
 * @param {Uint8Array} value - Bytes to append.
 * @private
 */
function pushChunked(bytes, value) {
  const CHUNK = 8192;
  for (let i = 0; i < value.length; i += CHUNK) {
    const end = Math.min(i + CHUNK, value.length);
    const slice = value.subarray(i, end);
    // Fast path: Array.prototype.push accepts an array argument via apply
    // with a bounded spread.
    bytes.push(...slice);
  }
}
