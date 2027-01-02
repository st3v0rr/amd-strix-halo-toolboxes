import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  NET_ACTIVE_BPS,
  TransferMeter,
  heldBytes,
  hfFileBytes,
  hfFilesBytes,
  hfShortHash,
  newestPartialBytes,
  parseNetDev,
  treeBytes,
} from '../src/lib/transfer.js'

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shx-transfer-'))
}

function write(root, rel, bytes) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, Buffer.alloc(bytes, 1))
  return abs
}

/** A file of `size` bytes with nothing written: what Xet reserves up front. */
function sparse(root, rel, size) {
  const abs = path.join(root, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const fd = fs.openSync(abs, 'w')
  fs.ftruncateSync(fd, size)
  fs.closeSync(fd)
  return abs
}

/* ------------------------------ partial names ----------------------------- */

test('the short hash matches huggingface_hub for a real partial seen on a box', () => {
  // `.cache/huggingface/download/3nJsnUdcCmdBOp4dLn_dEgZ50vw=.<etag>.incomplete`
  // was the partial of Qwen3-0.6B-Q8_0.gguf under huggingface_hub 1.4.1.
  assert.equal(hfShortHash('Qwen3-0.6B-Q8_0.gguf.metadata'), '3nJsnUdcCmdBOp4dLn_dEgZ50vw=')
})

test('a partial under the current hub naming counts for exactly its file', async () => {
  const dir = tmpDir()
  const etag = '9465e63a22add5354d9bb4b99e90117043c7124007664907259bd16d043bb031'
  write(dir, `.cache/huggingface/download/${hfShortHash('m-Q4.gguf.metadata')}.${etag}.incomplete`, 3000)
  // Another quant's partial in the same cache directory is not this file's.
  write(dir, `.cache/huggingface/download/${hfShortHash('m-Q8.gguf.metadata')}.abc.incomplete`, 7000)
  assert.equal(await hfFileBytes(dir, 'm-Q4.gguf', 10_000), 3000)
})

test('a partial in a subdirectory lives in the same subdirectory of the cache', async () => {
  const dir = tmpDir()
  write(dir, `.cache/huggingface/download/BF16/${hfShortHash('m-00002-of-00002.gguf.metadata')}.e.incomplete`, 500)
  assert.equal(await hfFileBytes(dir, 'BF16/m-00002-of-00002.gguf', 1000), 500)
})

test('older hub namings still count', async () => {
  const dir = tmpDir()
  write(dir, '.cache/huggingface/download/a.gguf.incomplete', 200)
  write(dir, 'b.gguf.incomplete', 300)
  assert.equal(await hfFilesBytes(dir, [{ path: 'a.gguf', size: 1000 }, { path: 'b.gguf', size: 1000 }]), 500)
})

test('a finished file counts with its listed size, never more', async () => {
  const dir = tmpDir()
  write(dir, 'm.gguf', 4000)
  assert.equal(await hfFileBytes(dir, 'm.gguf', 1000), 1000)
})

test('other files in the target directory are not progress of this download', async () => {
  // The old measurement summed every GGUF in the folder: with another quant
  // already there a new download started at 100 %.
  const dir = tmpDir()
  write(dir, 'm-Q8_0.gguf', 50_000)
  write(dir, '.cache/huggingface/download/zzz.other.incomplete', 20_000)
  assert.equal(await hfFilesBytes(dir, [{ path: 'm-Q4_K_M.gguf', size: 10_000 }]), 0)
})

/* --------------------------------- sparse --------------------------------- */

test('a sparse partial counts with what is written, not with what Xet reserved', async () => {
  // Xet sets the partial to its full size seconds into the download; measured
  // by size, the bar jumped to 100 % and stayed there for minutes.
  const dir = tmpDir()
  const abs = sparse(dir, `.cache/huggingface/download/${hfShortHash('m.gguf.metadata')}.e.incomplete`, 64 * 1024 * 1024)
  const held = heldBytes(fs.statSync(abs))
  assert.ok(held < 1024 * 1024, `a reserved but unwritten file holds next to nothing, got ${held}`)
  assert.ok((await hfFileBytes(dir, 'm.gguf', 64 * 1024 * 1024)) < 1024 * 1024)
})

test('without block counts the size is all there is', () => {
  assert.equal(heldBytes({ size: 1234 }), 1234)
  assert.equal(heldBytes({ size: 1234, blocks: 8 }), 1234)
  assert.equal(heldBytes({ size: 100_000, blocks: 8 }), 4096)
  assert.equal(heldBytes(null), 0)
})

/* ---------------------------- directory entries --------------------------- */

test('a directory splits into finished files and partials', async () => {
  const dir = tmpDir()
  write(dir, 'transformer/a.safetensors', 1000)
  write(dir, '.cache/huggingface/download/transformer/x.e.incomplete', 250)
  const { complete, partial } = await treeBytes(dir)
  assert.equal(partial, 250)
  assert.ok(complete >= 1000)
})

test('the partial written to last is the one being downloaded', async () => {
  const dir = tmpDir()
  const old = write(dir, 'a/old.e.incomplete', 900)
  const past = new Date(Date.now() - 60_000)
  fs.utimesSync(old, past, past)
  write(dir, 'b/new.e.incomplete', 300)
  assert.equal(await newestPartialBytes(dir), 300)
  // A leftover from an earlier attempt is not mistaken for the current file.
  assert.equal(await newestPartialBytes(dir, Date.now() + 60_000), 0)
})

/* ---------------------------------- network --------------------------------- */

const NET_DEV = `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999    100    0    0    0     0          0         0  9999999     100    0    0    0     0       0          0
enp5s0: 5000000   4000    0    0    0     0          0         0   100000     900    0    0    0     0       0          0
podman0: 3000000   2000    0    0    0     0          0         0   100000     900    0    0    0     0       0          0
veth0a1b: 3000000   2000    0    0    0     0          0         0   100000     900    0    0    0     0       0          0
`

test('on the host only physical interfaces count, so container traffic is not counted twice', () => {
  assert.equal(parseNetDev(NET_DEV), 5_000_000)
})

test('in a container everything but loopback counts', () => {
  const inside = `h1\nh2\n    lo: 50 1 0 0 0 0 0 0 50 1 0 0 0 0 0 0\n  eth0: 777 7 0 0 0 0 0 0 1 1 0 0 0 0 0 0\n`
  assert.equal(parseNetDev(inside, { host: false }), 777)
  assert.equal(parseNetDev('h1\nh2\n'), null)
})

/* ---------------------------------- meter ---------------------------------- */

test('the meter never moves backwards and derives rate and ETA', () => {
  const meter = new TransferMeter({ total: 1000 })
  meter.sample({ done: 100, now: 0 })
  meter.sample({ done: 300, now: 1000 })
  const after = meter.sample({ done: 200, now: 2000 })
  assert.equal(after.done, 300)
  assert.equal(after.pct, 30)
  assert.equal(after.total, 1000)
  assert.ok(after.rate > 0 && after.eta > 0)
})

test('a running bar does not claim 100 % before the last byte', () => {
  const meter = new TransferMeter({ total: 1000 })
  assert.equal(meter.sample({ done: 999, now: 0 }).pct, 99)
  assert.equal(meter.sample({ done: 1000, now: 1 }).pct, 100)
})

test('activity comes from new bytes or from a busy network, not from the clock', () => {
  const meter = new TransferMeter({ total: 1000, netScope: 'container' })
  meter.sample({ done: 10, net: 0, now: 0 })
  // No new bytes, no traffic: the last activity stays where it was.
  assert.equal(meter.sample({ done: 10, net: 100, now: 10_000 }).activeAt, new Date(0).toISOString())
  // Data arrives (Xet collecting in memory) while the disk holds still.
  const busy = meter.sample({ done: 10, net: 100 + NET_ACTIVE_BPS * 2, now: 11_000 })
  assert.equal(busy.activeAt, new Date(11_000).toISOString())
  assert.ok(busy.net > 0, "the shown rate is smoothed, the activity check uses the raw sample")
  assert.equal(busy.netScope, 'container')
  assert.equal(busy.rate, null, 'no bytes on disk, no disk rate')
})

test('with netProgress, data received ahead of the disk counts — flagged, and never as done', () => {
  // Xet on a box: 50 s of ~31 MB/s into memory, the file written at the end.
  const meter = new TransferMeter({ total: 1000, netProgress: true, netScope: 'box' })
  meter.sample({ done: 0, net: 5000, now: 0 })
  const mid = meter.sample({ done: 20, net: 5600, now: 20_000 })
  assert.equal(mid.done, 600)
  assert.equal(mid.estimated, true)
  assert.equal(mid.onDisk, 20)
  assert.ok(mid.rate > 0, 'the rate follows the estimate, so the ETA is not hours')
  // More received than the file has: stays below 100 % until the disk says so.
  assert.equal(meter.sample({ done: 20, net: 9999, now: 30_000 }).pct, 99)
  const end = meter.sample({ done: 1000, net: 9999, now: 31_000 })
  assert.equal(end.pct, 100)
  assert.equal(end.estimated, false)
})

test('without netProgress the network never moves the bar', () => {
  const meter = new TransferMeter({ total: 1000 })
  meter.sample({ done: 0, net: 0, now: 0 })
  assert.equal(meter.sample({ done: 10, net: 900, now: 1000 }).done, 10)
})

test('an offset places one transfer inside a larger one', () => {
  // Two origins of a Loom package: the second starts where the first ended.
  const meter = new TransferMeter({ total: 400, offset: 600, grandTotal: 1000, step: { index: 1, count: 2, label: 'Downloading large files' } })
  const snap = meter.sample({ done: 200, now: 0 })
  assert.equal(snap.done, 800)
  assert.equal(snap.total, 1000)
  assert.equal(snap.pct, 80)
  assert.equal(snap.step.index, 1)
})

test('on Linux a partly written sparse file holds what was written', async (t) => {
  // What the boxes do (XFS, checked against a real Xet download there). APFS
  // allocates differently once written to, so elsewhere this is skipped
  // rather than passed by accident.
  if (process.platform !== 'linux') return t.skip('the boxes run Linux')
  const dir = tmpDir()
  const abs = sparse(dir, 'probe', 8 * 1024 * 1024)
  if (heldBytes(fs.statSync(abs)) >= 8 * 1024 * 1024) return t.skip('no sparse files here')
  fs.appendFileSync(abs, Buffer.alloc(0))
  const fd = fs.openSync(abs, 'r+')
  fs.writeSync(fd, Buffer.alloc(1024 * 1024, 7), 0, 1024 * 1024, 0)
  fs.closeSync(fd)
  try {
    execFileSync('sync')
  } catch {
    /* not everywhere */
  }
  const held = heldBytes(fs.statSync(abs))
  assert.ok(held >= 1024 * 1024 && held < 8 * 1024 * 1024, `1 MiB written of 8 reserved, held ${held}`)
})
