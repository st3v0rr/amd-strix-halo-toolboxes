import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { mtpLayers, readGgufMetadata } from '../src/models/gguf.js'

// Minimal GGUF writer for the tests: header plus key/value block, no tensors.
const str = (s) => {
  const b = Buffer.from(s, 'utf8')
  const len = Buffer.alloc(8)
  len.writeBigUInt64LE(BigInt(b.length))
  return Buffer.concat([len, b])
}
const u32 = (n) => {
  const b = Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
const u64 = (n) => {
  const b = Buffer.alloc(8)
  b.writeBigUInt64LE(BigInt(n))
  return b
}

const kv = {
  string: (key, value) => Buffer.concat([str(key), u32(8), str(value)]),
  u32: (key, value) => Buffer.concat([str(key), u32(4), u32(value)]),
  f32: (key, value) => {
    const b = Buffer.alloc(4)
    b.writeFloatLE(value)
    return Buffer.concat([str(key), u32(6), b])
  },
  strings: (key, values) => Buffer.concat([str(key), u32(9), u32(8), u64(values.length), ...values.map(str)]),
  i32s: (key, count) => Buffer.concat([str(key), u32(9), u32(5), u64(count), Buffer.alloc(4 * count)]),
}

function gguf(entries, { magic = 'GGUF', version = 3 } = {}) {
  return Buffer.concat([Buffer.from(magic, 'latin1'), u32(version), u64(0), u64(entries.length), ...entries])
}

function write(buf) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-test-'))
  const file = path.join(dir, 'model.gguf')
  fs.writeFileSync(file, buf)
  return file
}

test('reads scalars and skips arrays, including ones larger than a read chunk', async () => {
  const file = write(
    gguf([
      kv.string('general.architecture', 'qwen4exp'),
      kv.strings('tokenizer.ggml.tokens', ['a', 'bb', 'ccc']),
      // 2 MiB of i32s: forces a skip past the buffered chunk.
      kv.i32s('tokenizer.ggml.token_type', 512 * 1024),
      kv.u32('qwen4exp.block_count', 48),
      kv.f32('qwen4exp.rope.freq_base', 1000000),
    ]),
  )
  const meta = await readGgufMetadata(file)
  assert.equal(meta['general.architecture'], 'qwen4exp')
  assert.equal(meta['qwen4exp.block_count'], 48)
  assert.equal(meta['qwen4exp.rope.freq_base'], 1000000)
  assert.equal('tokenizer.ggml.tokens' in meta, false)
})

test('a model with its own MTP head reports its layers', async () => {
  const file = write(
    gguf([
      kv.string('general.architecture', 'qwen4exp'),
      kv.strings('tokenizer.ggml.tokens', ['x', 'y']),
      kv.u32('qwen4exp.nextn_predict_layers', 2),
    ]),
  )
  assert.equal(await mtpLayers(file), 2)
})

test('a model without the key, or with zero layers, has no MTP head', async () => {
  const none = write(gguf([kv.string('general.architecture', 'qwen3next'), kv.u32('qwen3next.block_count', 48)]))
  assert.equal(await mtpLayers(none), 0)
  const zero = write(gguf([kv.string('general.architecture', 'qwen35'), kv.u32('qwen35.nextn_predict_layers', 0)]))
  assert.equal(await mtpLayers(zero), 0)
})

test('another architecture\'s key does not count', async () => {
  const file = write(gguf([kv.string('general.architecture', 'llama'), kv.u32('qwen4exp.nextn_predict_layers', 1)]))
  assert.equal(await mtpLayers(file), 0)
})

test('a file that is not GGUF, or ends early, is refused', async () => {
  await assert.rejects(readGgufMetadata(write(Buffer.from('not a model at all'))), /Not a GGUF file/)
  const full = gguf([kv.string('general.architecture', 'qwen4exp'), kv.u32('qwen4exp.nextn_predict_layers', 1)])
  await assert.rejects(readGgufMetadata(write(full.subarray(0, full.length - 3))), /ends in the middle/)
  await assert.rejects(readGgufMetadata(write(gguf([], { version: 1 }))), /version 1/)
})
