import fsp from 'node:fs/promises'

/**
 * The tensor layout of a GGUF file: every tensor's name, shape, type, offset
 * and byte size, and where the data section starts. Enough to tell whether two
 * files store the same tensors the same way, and to move tensor bytes from one
 * into the other's layout.
 *
 * Reads only the header — a few megabytes, most of it the tokenizer — from a
 * file, or from a buffer (the first bytes of a remote file, fetched with a
 * Range request). A buffer that ends inside the header throws NeedMoreBytes,
 * with how much to fetch.
 */

/** Bytes per block and elements per block, by ggml type id. */
const BLOCK = {
  0: [4, 1], 1: [2, 1], 2: [18, 32], 3: [20, 32], 6: [22, 32], 7: [24, 32], 8: [34, 32], 9: [36, 32],
  10: [84, 256], 11: [110, 256], 12: [144, 256], 13: [176, 256], 14: [210, 256], 15: [292, 256],
  16: [66, 256], 17: [74, 256], 18: [98, 256], 19: [50, 256], 20: [18, 32], 21: [110, 256], 22: [82, 256],
  23: [136, 256], 24: [1, 1], 25: [2, 1], 26: [4, 1], 27: [8, 1], 28: [8, 1], 29: [56, 256], 30: [2, 1],
}
export const TYPE_NAME = {
  0: 'f32', 1: 'f16', 2: 'q4_0', 3: 'q4_1', 6: 'q5_0', 7: 'q5_1', 8: 'q8_0', 9: 'q8_1', 10: 'q2_k', 11: 'q3_k',
  12: 'q4_k', 13: 'q5_k', 14: 'q6_k', 15: 'q8_k', 16: 'iq2_xxs', 17: 'iq2_xs', 18: 'iq3_xxs', 19: 'iq1_s',
  20: 'iq4_nl', 21: 'iq3_s', 22: 'iq2_s', 23: 'iq4_xs', 24: 'i8', 25: 'i16', 26: 'i32', 27: 'i64', 28: 'f64',
  29: 'iq1_m', 30: 'bf16',
}

export class NeedMoreBytes extends Error {
  constructor(atLeast) {
    super(`GGUF header needs more than ${atLeast} bytes`)
    this.atLeast = atLeast
  }
}

const SCALAR = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 }

/**
 * Parse a header from a buffer holding at least the whole header.
 *
 * @param {Buffer} buf
 * @returns {{kv: Record<string, unknown>, tensors: {name: string, dims: number[], type: number, offset: number, size: number}[], dataStart: number}}
 */
export function parseLayout(buf) {
  let o = 0
  const need = (n) => {
    if (o + n > buf.length) throw new NeedMoreBytes(Math.max(buf.length * 2, o + n))
  }
  const u32 = () => (need(4), (o += 4), buf.readUInt32LE(o - 4))
  const u64 = () => (need(8), (o += 8), Number(buf.readBigUInt64LE(o - 8)))
  const str = () => {
    const n = u64()
    need(n)
    o += n
    return buf.toString('utf8', o - n, o)
  }
  const scalar = (t) => {
    need(SCALAR[t])
    const at = o
    o += SCALAR[t]
    switch (t) {
      case 0: return buf.readUInt8(at)
      case 1: return buf.readInt8(at)
      case 2: return buf.readUInt16LE(at)
      case 3: return buf.readInt16LE(at)
      case 4: return buf.readUInt32LE(at)
      case 5: return buf.readInt32LE(at)
      case 6: return buf.readFloatLE(at)
      case 7: return buf.readUInt8(at) !== 0
      case 10: return Number(buf.readBigUInt64LE(at))
      case 11: return Number(buf.readBigInt64LE(at))
      case 12: return buf.readDoubleLE(at)
      default: throw new Error(`unknown GGUF value type ${t}`)
    }
  }
  const value = (t) => {
    if (t === 8) return str()
    if (t === 9) {
      const at = u32()
      const n = u64()
      if (at === 8) {
        for (let i = 0; i < n; i++) str()
        return `<${n} strings>`
      }
      if (!(at in SCALAR)) throw new Error(`unsupported GGUF array type ${at}`)
      need(SCALAR[at] * n)
      o += SCALAR[at] * n
      return `<${n} values>`
    }
    return scalar(t)
  }

  need(24)
  if (buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('keine GGUF-Datei')
  o = 4
  u32() // version
  const tensorCount = u64()
  const kvCount = u64()
  const kv = {}
  for (let i = 0; i < kvCount; i++) {
    const key = str()
    kv[key] = value(u32())
  }
  const tensors = []
  for (let i = 0; i < tensorCount; i++) {
    const name = str()
    const nd = u32()
    const dims = []
    for (let d = 0; d < nd; d++) dims.push(u64())
    const type = u32()
    const offset = u64()
    if (!BLOCK[type]) throw new Error(`unbekannter Tensortyp ${type} bei ${name}`)
    const elements = dims.reduce((a, b) => a * b, 1)
    const [bytes, per] = BLOCK[type]
    while (dims.length > 1 && dims[dims.length - 1] === 1) dims.pop()
    tensors.push({ name, dims, type, offset, size: (elements / per) * bytes })
  }
  const alignment = Number(kv['general.alignment'] ?? 32)
  return { kv, tensors, dataStart: Math.ceil(o / alignment) * alignment }
}

/** The layout of a file on disk, reading only as much of it as the header takes. */
export async function readLayout(file) {
  const handle = await fsp.open(file, 'r')
  try {
    let size = 16 << 20
    for (;;) {
      const buf = Buffer.alloc(size)
      const { bytesRead } = await handle.read(buf, 0, size, 0)
      try {
        return parseLayout(buf.subarray(0, bytesRead))
      } catch (err) {
        if (!(err instanceof NeedMoreBytes) || bytesRead < size || size >= 1 << 30) throw err
        size = Math.max(size * 2, err.atLeast)
      }
    }
  } finally {
    await handle.close()
  }
}

/**
 * The shard files of a split GGUF, from its first shard's name
 * (`…-00001-of-00004.gguf`); a single file is its own list.
 */
export function shardPaths(first) {
  const m = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(first)
  if (!m) return [first]
  const count = Number(m[2])
  return Array.from({ length: count }, (_, i) => `${m[1]}-${String(i + 1).padStart(5, '0')}-of-${m[2]}.gguf`)
}
