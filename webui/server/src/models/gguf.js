import fsp from 'node:fs/promises'

/**
 * A minimal GGUF metadata reader: the key/value block at the head of a file,
 * scalars only.
 *
 * Just enough to answer questions about a model before a server is started
 * from it (today: does it carry its own MTP head?). It reads in chunks, skips
 * arrays such as the tokenizer's vocabulary without keeping them, and stops as
 * soon as the caller has what it asked for, so a 60 GB model costs a few
 * megabytes of reading. For a sharded model pass the first shard: only that
 * one holds the full metadata.
 *
 * Layout (GGUF v2/v3, little endian): "GGUF", u32 version, u64 tensor count,
 * u64 key/value count, then per entry a string key, a u32 type and the value.
 * A string is a u64 length followed by UTF-8 bytes.
 */

const CHUNK = 1 << 20
/** Metadata beyond this is not a real model; stop rather than read on. */
const MAX_METADATA_BYTES = 256 * CHUNK

const T = {
  U8: 0,
  I8: 1,
  U16: 2,
  I16: 3,
  U32: 4,
  I32: 5,
  F32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  U64: 10,
  I64: 11,
  F64: 12,
}

const FIXED_SIZE = {
  [T.U8]: 1,
  [T.I8]: 1,
  [T.U16]: 2,
  [T.I16]: 2,
  [T.U32]: 4,
  [T.I32]: 4,
  [T.F32]: 4,
  [T.BOOL]: 1,
  [T.U64]: 8,
  [T.I64]: 8,
  [T.F64]: 8,
}

class Reader {
  constructor(handle) {
    this.handle = handle
    this.buf = Buffer.alloc(0)
    this.pos = 0 // position in buf
    this.filePos = 0 // file offset of buf[0]
  }

  get offset() {
    return this.filePos + this.pos
  }

  async ensure(n) {
    if (this.pos + n <= this.buf.length) return
    if (this.offset + n > MAX_METADATA_BYTES) throw new Error('GGUF-Metadaten ungewöhnlich groß')
    const rest = this.buf.subarray(this.pos)
    const want = Math.max(n - rest.length, CHUNK)
    const more = Buffer.alloc(want)
    const start = this.filePos + this.buf.length
    const { bytesRead } = await this.handle.read(more, 0, want, start)
    this.filePos += this.pos
    this.buf = Buffer.concat([rest, more.subarray(0, bytesRead)])
    this.pos = 0
    if (this.buf.length < n) throw new Error('GGUF-Datei endet mitten in den Metadaten')
  }

  async skip(n) {
    const inBuf = this.buf.length - this.pos
    if (n <= inBuf) {
      this.pos += n
      return
    }
    // Jump past the buffer without reading what lies in between.
    this.filePos += this.buf.length + (n - inBuf)
    this.buf = Buffer.alloc(0)
    this.pos = 0
    if (this.filePos > MAX_METADATA_BYTES) throw new Error('GGUF-Metadaten ungewöhnlich groß')
  }

  async u32() {
    await this.ensure(4)
    const v = this.buf.readUInt32LE(this.pos)
    this.pos += 4
    return v
  }

  async u64() {
    await this.ensure(8)
    const v = this.buf.readBigUInt64LE(this.pos)
    this.pos += 8
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('GGUF-Wert außerhalb des Zahlenbereichs')
    return Number(v)
  }

  async string() {
    const len = await this.u64()
    await this.ensure(len)
    const s = this.buf.toString('utf8', this.pos, this.pos + len)
    this.pos += len
    return s
  }

  async scalar(type) {
    const size = FIXED_SIZE[type]
    if (type === T.STRING) return this.string()
    if (size === undefined) throw new Error(`Unbekannter GGUF-Typ ${type}`)
    await this.ensure(size)
    const b = this.buf
    const p = this.pos
    this.pos += size
    switch (type) {
      case T.U8:
        return b.readUInt8(p)
      case T.I8:
        return b.readInt8(p)
      case T.U16:
        return b.readUInt16LE(p)
      case T.I16:
        return b.readInt16LE(p)
      case T.U32:
        return b.readUInt32LE(p)
      case T.I32:
        return b.readInt32LE(p)
      case T.F32:
        return b.readFloatLE(p)
      case T.BOOL:
        return b.readUInt8(p) !== 0
      case T.U64:
        return Number(b.readBigUInt64LE(p))
      case T.I64:
        return Number(b.readBigInt64LE(p))
      case T.F64:
        return b.readDoubleLE(p)
      default:
        throw new Error(`Unbekannter GGUF-Typ ${type}`)
    }
  }

  async skipArray() {
    const elemType = await this.u32()
    const count = await this.u64()
    if (elemType === T.STRING) {
      for (let i = 0; i < count; i++) await this.skip(await this.u64())
    } else if (elemType === T.ARRAY) {
      for (let i = 0; i < count; i++) await this.skipArray()
    } else {
      const size = FIXED_SIZE[elemType]
      if (size === undefined) throw new Error(`Unbekannter GGUF-Typ ${elemType}`)
      await this.skip(size * count)
    }
  }
}

/**
 * Read a GGUF file's scalar metadata.
 *
 * @param {string} file absolute path; for a sharded model, the first shard
 * @param {{done?: (meta: Record<string, unknown>) => boolean}} [opts] stop
 *   early once this returns true for what has been read so far
 * @returns {Promise<Record<string, unknown>>} key → value; arrays are left out
 */
export async function readGgufMetadata(file, { done } = {}) {
  const handle = await fsp.open(file, 'r')
  try {
    const r = new Reader(handle)
    await r.ensure(4)
    if (r.buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('Keine GGUF-Datei')
    r.pos = 4
    const version = await r.u32()
    if (version < 2) throw new Error(`GGUF-Version ${version} wird nicht unterstützt`)
    await r.u64() // tensor count
    const kvCount = await r.u64()

    const meta = {}
    for (let i = 0; i < kvCount; i++) {
      const key = await r.string()
      const type = await r.u32()
      if (type === T.ARRAY) await r.skipArray()
      else meta[key] = await r.scalar(type)
      if (done?.(meta)) break
    }
    return meta
  } finally {
    await handle.close()
  }
}

/**
 * How many multi-token-prediction layers a model carries in its own file.
 *
 * llama.cpp records them as `<arch>.nextn_predict_layers`; a model with a
 * value above zero can run `--spec-type draft-mtp` without a separate draft
 * file (Qwen4, for one). Zero when the key is absent.
 *
 * @param {string} file absolute path of the model (first shard)
 * @returns {Promise<number>}
 */
export async function mtpLayers(file) {
  const key = (meta) => `${meta['general.architecture']}.nextn_predict_layers`
  const meta = await readGgufMetadata(file, {
    done: (m) => typeof m['general.architecture'] === 'string' && key(m) in m,
  })
  const n = meta[key(meta)]
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}
