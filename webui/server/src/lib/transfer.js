import { createHash } from 'node:crypto'
import fsp from 'node:fs/promises'
import path from 'node:path'

/**
 * Measuring a download from the outside, the same way for every kind of
 * download this app runs (GGUF files, a Loom package's large files, a media
 * API profile).
 *
 * The downloaders' own output cannot be relied on: `hf download` prints only a
 * file counter ("Fetching 1 files: 0/1 … 1/1") when its stderr is not a
 * terminal, and loom-fetch's console prints each phase at most every thirty
 * seconds. So the bytes are counted where they land, and only for the files
 * the download is about:
 *
 *  - A finished file counts with its expected size.
 *  - A partial counts with the blocks it occupies, not its apparent size. Xet
 *    reserves the whole file up front as a sparse file, so `size` jumps to
 *    100 % seconds into a download that then runs for minutes; the allocated
 *    blocks grow with the data actually written.
 *  - huggingface_hub (1.x, 2.x) parks a partial of `<dir>/<name>` under
 *    `<local-dir>/.cache/huggingface/download/<dir>/<b64(sha1(<name>.metadata))>.<etag>.incomplete`;
 *    older versions used `<path>.incomplete` there or next to the target. All
 *    three are looked at.
 *
 * Between the two, Xet collects data in memory for seconds at a time without
 * writing anything. Whether a download is alive is therefore also read from
 * the network counters: the receive rate of the network namespace the
 * downloader runs in (a container's own, or the host's for `hf` on the host).
 */

/** Below this receive rate the network counts as idle (bytes/s). */
export const NET_ACTIVE_BPS = 128 * 1024
/** Smoothing factor for rates; ~5 s of history at one sample a second. */
const EWMA_ALPHA = 0.3

/** huggingface_hub's `_short_hash`. */
export function hfShortHash(name) {
  return createHash('sha1').update(name).digest('base64').replace(/\+/g, '-').replace(/\//g, '_')
}

/**
 * Bytes a file actually holds: its allocated blocks, capped at its size.
 * Where the platform reports no blocks, the size.
 */
export function heldBytes(stat) {
  if (!stat) return 0
  const blocks = Number(stat.blocks)
  if (!Number.isFinite(blocks)) return stat.size
  return Math.min(stat.size, blocks * 512)
}

async function statOrNull(abs) {
  try {
    const stat = await fsp.stat(abs)
    return stat.isFile() ? stat : null
  } catch {
    return null
  }
}

/**
 * Bytes of one file of a huggingface_hub `--local-dir` download that are on
 * disk: finished, or partial in any of the places hub versions put partials.
 *
 * @param {string} localDir
 * @param {string} relPath path in the repository
 * @param {number} expected size from the Hub
 */
export async function hfFileBytes(localDir, relPath, expected) {
  const final = await statOrNull(path.join(localDir, relPath))
  if (final && final.size >= expected) return expected

  const dir = path.posix.dirname(relPath)
  const name = path.posix.basename(relPath)
  const cacheDir = path.join(localDir, '.cache', 'huggingface', 'download', dir === '.' ? '' : dir)
  const prefix = `${hfShortHash(`${name}.metadata`)}.`

  let best = final ? heldBytes(final) : 0
  const legacy = [path.join(localDir, '.cache', 'huggingface', 'download', `${relPath}.incomplete`), path.join(localDir, `${relPath}.incomplete`)]
  for (const abs of legacy) best = Math.max(best, heldBytes(await statOrNull(abs)))
  try {
    for (const entry of await fsp.readdir(cacheDir)) {
      if (entry.startsWith(prefix) && entry.endsWith('.incomplete')) {
        best = Math.max(best, heldBytes(await statOrNull(path.join(cacheDir, entry))))
      }
    }
  } catch {
    /* no cache directory yet */
  }
  return Math.min(expected, best)
}

/** Sum of `hfFileBytes` over a selection. */
export async function hfFilesBytes(localDir, files) {
  let total = 0
  for (const file of files) total += await hfFileBytes(localDir, file.path, file.size ?? 0)
  return total
}

/**
 * Bytes held by every file below `dir`, split into finished files and
 * huggingface_hub partials (`*.incomplete`). Lock and metadata files are
 * empty or tiny and count as finished.
 */
export async function treeBytes(dir, maxDepth = 12) {
  let complete = 0
  let partial = 0
  async function walk(current, depth) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name)
      if (entry.isDirectory()) {
        await walk(abs, depth + 1)
      } else if (entry.isFile()) {
        const held = heldBytes(await statOrNull(abs))
        if (entry.name.endsWith('.incomplete')) partial += held
        else complete += held
      }
    }
  }
  await walk(dir, 0)
  return { complete, partial }
}

/**
 * The partial below `dir` written to most recently, if it was touched at or
 * after `since` (ms). For a download that fetches one file at a time into a
 * staging directory whose file name is not known up front.
 */
export async function newestPartialBytes(dir, since = 0, maxDepth = 8) {
  let newest = null
  async function walk(current, depth) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const abs = path.join(current, entry.name)
      if (entry.isDirectory()) await walk(abs, depth + 1)
      else if (entry.name.endsWith('.incomplete')) {
        const stat = await statOrNull(abs)
        if (stat && stat.mtimeMs >= since && (!newest || stat.mtimeMs > newest.mtimeMs)) newest = stat
      }
    }
  }
  await walk(dir, 0)
  return newest ? heldBytes(newest) : 0
}

/** Interfaces that only relay what a physical one already counted. */
const VIRTUAL_IF = /^(lo|veth|podman|cni|virbr|docker|br-|tap|tun|flannel|vxlan|kube|wg)/

/**
 * Received bytes in one network namespace, from a `/proc/…/net/dev` text.
 * Loopback and virtual relay interfaces are left out on the host, where the
 * same bytes also pass the physical interface; inside a container only
 * loopback is.
 *
 * @param {string} text
 * @param {{host?: boolean}} [opts]
 * @returns {number|null}
 */
export function parseNetDev(text, { host = true } = {}) {
  let total = 0
  let seen = false
  for (const line of String(text).split('\n').slice(2)) {
    const m = /^\s*([^:\s]+):\s*(\d+)/.exec(line)
    if (!m) continue
    const name = m[1]
    if (name === 'lo' || (host && VIRTUAL_IF.test(name))) continue
    total += Number(m[2])
    seen = true
  }
  return seen ? total : null
}

/**
 * A reader of received bytes for the host (`pid` null) or for the network
 * namespace of a process — a container's, say. Returns null when the
 * counters cannot be read (another user's process, no /proc).
 *
 * @param {number|null} [pid]
 * @returns {() => Promise<number|null>}
 */
export function netReader(pid = null) {
  const file = pid ? `/proc/${pid}/net/dev` : '/proc/net/dev'
  return async () => {
    try {
      return parseNetDev(await fsp.readFile(file, 'utf8'), { host: !pid })
    } catch {
      return null
    }
  }
}

/**
 * Turns samples of bytes done (and, optionally, of received network bytes)
 * into the progress record every download reports:
 *
 * `{pct, done, total, rate, eta, net, netScope, activeAt, step, phase, files}`
 *
 * - `done` never moves backwards; `pct` is null while the total is unknown.
 * - `rate` is the smoothed growth of `done`, `eta` follows from it.
 * - `net` is the smoothed receive rate, `netScope` says whose ('container'
 *   or 'box'), so the UI can say how far to trust it.
 * - `activeAt` is the last moment bytes grew or the network was busy. A
 *   download whose `activeAt` is minutes old is stuck, whatever its bar says.
 */
export class TransferMeter {
  /**
   * @param {{total?: number|null, offset?: number, grandTotal?: number|null, netScope?: 'box'|'container'|null, step?: object|null, netProgress?: boolean}} [opts]
   *        `offset`/`grandTotal` place this transfer inside a larger one
   *        (several origins of one Loom package), so the bar runs through.
   *        `netProgress` lets the bytes received since the start count as
   *        progress where they are ahead of the disk: Xet collects a file in
   *        memory for most of its download and writes it in one burst at the
   *        end (measured: 50 s at 0 %, then 100 % within 8 s). Capped below
   *        100 % — only the disk, or the downloader's exit, says done — and
   *        flagged as `estimated` so the UI can say so.
   */
  constructor({ total = null, offset = 0, grandTotal = null, netScope = null, step = null, netProgress = false } = {}) {
    this.total = total
    this.offset = offset
    this.grandTotal = grandTotal
    this.netScope = netScope
    this.step = step
    this.phase = null
    this.files = null
    this.done = 0
    this.rate = null
    this.net = null
    this.last = null
    this.lastNet = null
    this.activeAt = null
    this.netProgress = netProgress
    this.netStart = null
    this.onDisk = 0
    this.estimated = false
  }

  /**
   * @param {{done?: number|null, net?: number|null, now?: number}} sample
   */
  sample({ done = null, net = null, now = Date.now() } = {}) {
    if (net !== null && Number.isFinite(net) && this.netStart === null) this.netStart = net
    if (done !== null && Number.isFinite(done)) {
      this.onDisk = Math.max(this.onDisk, this.total ? Math.min(done, this.total) : done)
      let effective = this.onDisk
      if (this.netProgress && this.total && net !== null && Number.isFinite(net) && this.onDisk < this.total) {
        // Received, but not yet on disk; never claims the last percent.
        const received = Math.min(net - this.netStart, Math.floor(this.total * 0.99))
        if (received > this.onDisk) effective = received
      }
      if (effective > this.done) {
        this.activeAt = now
        this.done = effective
      }
      this.estimated = this.done > this.onDisk
    }
    if (this.last && now > this.last.at) {
      const sample = ((this.done - this.last.done) * 1000) / (now - this.last.at)
      this.rate = this.rate === null ? sample : this.rate * (1 - EWMA_ALPHA) + sample * EWMA_ALPHA
    }
    this.last = { at: now, done: this.done }

    if (net !== null && Number.isFinite(net)) {
      if (this.lastNet && now > this.lastNet.at && net >= this.lastNet.bytes) {
        const sample = ((net - this.lastNet.bytes) * 1000) / (now - this.lastNet.at)
        this.net = this.net === null ? sample : this.net * (1 - EWMA_ALPHA) + sample * EWMA_ALPHA
        if (sample >= NET_ACTIVE_BPS) this.activeAt = now
      }
      this.lastNet = { at: now, bytes: net }
    }
    if (this.activeAt === null) this.activeAt = now
    return this.snapshot()
  }

  /** Something happened that is not a byte count (a progress event, say). */
  touch(now = Date.now()) {
    this.activeAt = now
  }

  snapshot() {
    const total = this.grandTotal ?? this.total
    const done = this.offset + this.done
    const rate = this.rate && this.rate >= 1 ? Math.round(this.rate) : null
    return {
      pct: total ? Math.min(100, Math.floor((done / total) * 100)) : null,
      done: total || this.done ? done : null,
      total: total ?? null,
      rate,
      eta: rate && total ? Math.round(Math.max(0, total - done) / rate) : null,
      net: this.net !== null && this.net >= 1 ? Math.round(this.net) : null,
      netScope: this.netScope,
      activeAt: this.activeAt !== null ? new Date(this.activeAt).toISOString() : null,
      step: this.step,
      phase: this.phase,
      files: this.files,
      estimated: this.estimated,
      onDisk: this.estimated ? this.offset + this.onDisk : null,
    }
  }
}

/** A progress record for a stretch with no byte counter (installing, checking). */
export function stageProgress({ pct = null, step = null, phase = null, files = null, activeAt = new Date().toISOString() } = {}) {
  return { pct, done: null, total: null, rate: null, eta: null, net: null, netScope: null, activeAt, step, phase, files }
}
