import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { compareLayouts, graft, mainOrigin, parseKld, tensorTypeFile } from '../src/loom/convert.js'
import { NeedMoreBytes, parseLayout, readLayout, shardPaths } from '../src/loom/gguf-layout.js'

/** A minimal GGUF v3: some string metadata, f32 tensors, 32-byte alignment. */
function writeGguf(file, { kv = {}, tensors }) {
  const parts = []
  const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); parts.push(b) }
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); parts.push(b) }
  const str = (s) => { u64(Buffer.byteLength(s)); parts.push(Buffer.from(s)) }
  parts.push(Buffer.from('GGUF'))
  u32(3)
  u64(tensors.length)
  u64(Object.keys(kv).length)
  for (const [k, v] of Object.entries(kv)) { str(k); u32(8); str(v) }
  let offset = 0
  const placed = tensors.map((t) => {
    const size = t.values.length * 4
    const at = offset
    offset += Math.ceil(size / 32) * 32
    return { ...t, at, size }
  })
  for (const t of placed) { str(t.name); u32(t.dims.length); for (const d of t.dims) u64(d); u32(t.type ?? 0); u64(t.at) }
  let header = Buffer.concat(parts)
  const dataStart = Math.ceil(header.length / 32) * 32
  header = Buffer.concat([header, Buffer.alloc(dataStart - header.length)])
  const data = Buffer.alloc(offset)
  for (const t of placed) Float32Array.from(t.values).forEach((v, i) => data.writeFloatLE(v, t.at + i * 4))
  fs.writeFileSync(file, Buffer.concat([header, data]))
  return { dataStart, size: dataStart + offset }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shx-convert-'))

test('layout parsing: offsets, data start, and a header that needs more bytes', async () => {
  const dir = tmp()
  const file = path.join(dir, 'a.gguf')
  const { dataStart } = writeGguf(file, { kv: { 'general.name': 'ref' }, tensors: [{ name: 'w.0', dims: [4, 2], values: [1, 2, 3, 4, 5, 6, 7, 8] }, { name: 'n.0', dims: [3], values: [9, 9, 9] }] })
  const layout = await readLayout(file)
  assert.equal(layout.dataStart, dataStart)
  assert.deepEqual(layout.tensors.map((t) => [t.name, t.dims.join('x'), t.offset, t.size]), [['w.0', '4x2', 0, 32], ['n.0', '3', 32, 12]])
  assert.throws(() => parseLayout(fs.readFileSync(file).subarray(0, 40)), NeedMoreBytes)
  assert.deepEqual(shardPaths('/m/x-00001-of-00003.gguf'), ['/m/x-00001-of-00003.gguf', '/m/x-00002-of-00003.gguf', '/m/x-00003-of-00003.gguf'])
  assert.deepEqual(shardPaths('/m/single.gguf'), ['/m/single.gguf'])
})

test('comparison: same layout copies, other types requantize, missing or reshaped tensors are incompatible', () => {
  const ref = [{ tensors: [{ name: 'a', dims: [256, 2], type: 12, size: 288 }, { name: 'b', dims: [4], type: 0, size: 16 }] }]
  const src = (over = {}) => new Map([['a', { dims: [256, 2], type: 12, size: 288, ...over.a }], ['b', { dims: [4], type: 0, size: 16 }]])
  assert.equal(compareLayouts(ref, src()).mode, 'copy')
  const re = compareLayouts(ref, src({ a: { type: 8, size: 544 } }))
  assert.equal(re.mode, 'requantize')
  assert.deepEqual(re.typeChanges, { 'q8_0→q4_k': 1 })
  assert.ok(re.sourceBits > re.targetBits)
  assert.equal(compareLayouts(ref, new Map([['b', { dims: [4], type: 0, size: 16 }]])).mode, 'incompatible')
  assert.equal(compareLayouts(ref, src({ a: { dims: [256, 3] } })).mode, 'incompatible')
})

test('the model is the largest GGUF set of the origins; projector and MTP head are carried along', () => {
  const GB = 2 ** 30
  const main = mainOrigin([
    { origin: 'model', repo: 'loom-fun/x-loom', files: [{ path: 'mtp-Q8_0.gguf', size: 2 * GB }] },
    {
      origin: 'checkpoint',
      repo: 'unsloth/X-GGUF',
      files: [
        { path: 'UD-Q4_K_XL/X-UD-Q4_K_XL-00001-of-00003.gguf', size: 10_000_000 },
        { path: 'UD-Q4_K_XL/X-UD-Q4_K_XL-00002-of-00003.gguf', size: 50 * GB },
        { path: 'UD-Q4_K_XL/X-UD-Q4_K_XL-00003-of-00003.gguf', size: 40 * GB },
        { path: 'mmproj-BF16.gguf', size: 0.9 * GB },
        { path: 'MTP/mtp-Q8_0.gguf', size: 2.6 * GB },
      ],
    },
  ])
  assert.equal(main.origin, 'checkpoint')
  assert.equal(main.model.length, 3, 'all three shards, the small first one included')
  assert.deepEqual(main.extra.map((f) => f.path), ['mmproj-BF16.gguf', 'MTP/mtp-Q8_0.gguf'])
})

test('graft: the template header byte for byte, each tensor moved to the template offset by name', async () => {
  const dir = tmp()
  const refFile = path.join(dir, 'ref.gguf')
  const srcFile = path.join(dir, 'src.gguf')
  // The template orders the tensors differently and has other metadata.
  const ref = writeGguf(refFile, { kv: { 'general.name': 'template', 'x.note': 'longer metadata here' }, tensors: [{ name: 'n.0', dims: [3], values: [0, 0, 0] }, { name: 'w.0', dims: [4, 2], values: [0, 0, 0, 0, 0, 0, 0, 0] }] })
  writeGguf(srcFile, { kv: { 'general.name': 'abliterated' }, tensors: [{ name: 'w.0', dims: [4, 2], values: [1, 2, 3, 4, 5, 6, 7, 8] }, { name: 'n.0', dims: [3], values: [7, 8, 9] }, { name: 'mtp.extra', dims: [2], values: [5, 5] }] })
  const refLayout = await readLayout(refFile)
  const srcLayout = await readLayout(srcFile)
  const map = new Map(srcLayout.tensors.map((t) => [t.name, { ...t, file: srcFile, at: srcLayout.dataStart + t.offset }]))
  const out = path.join(dir, 'out')
  await graft([{ path: 'model.gguf', size: ref.size, layout: refLayout, header: fs.readFileSync(refFile).subarray(0, refLayout.dataStart) }], map, out)
  const result = fs.readFileSync(path.join(out, 'model.gguf'))
  assert.equal(result.length, ref.size)
  assert.ok(result.subarray(0, refLayout.dataStart).equals(fs.readFileSync(refFile).subarray(0, refLayout.dataStart)), 'header identical')
  const read = (name) => {
    const t = refLayout.tensors.find((x) => x.name === name)
    return Array.from({ length: t.size / 4 }, (_, i) => result.readFloatLE(refLayout.dataStart + t.offset + i * 4))
  }
  assert.deepEqual(read('w.0'), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(read('n.0'), [7, 8, 9])
})

test('quantize type list: anchored exact names, multi-dimensional tensors only', () => {
  const txt = tensorTypeFile([{ tensors: [{ name: 'blk.1.attn_q.weight', dims: [256, 256], type: 14 }, { name: 'blk.1.norm', dims: [256], type: 0 }] }])
  assert.equal(txt, '^blk\\.1\\.attn_q\\.weight$=q6_k\n')
})

test('the KL-divergence summary of llama-perplexity is read', () => {
  const out = 'Mean PPL(Q)/PPL(base)         :   1.000401 ±   0.002139\nMean    KLD:   0.026521 ±   0.000500\nSame top p: 93.270 ± 0.175 %\n'
  assert.deepEqual(parseKld(out), { kld: 0.026521, sameTop: 93.27, pplRatio: 1.000401 })
  assert.deepEqual(parseKld('nothing'), { kld: null, sameTop: null, pplRatio: null })
})
