import fs from 'node:fs'
import path from 'node:path'

import { IMAGE_REPO, JOB_FINISHED_STATUS, LOOM_TAGS } from '../../../shared/constants.js'
import { stateDir } from '../config/paths.js'
import { AppError, badRequest, conflict, failedDependency } from '../lib/errors.js'
import { run, stream, which } from '../lib/exec.js'
import { log } from '../lib/log.js'
import { runDownload } from '../models/download.js'
import { safeResolve } from '../models/paths.js'
import { diskUsage, invalidateModelCache } from '../models/scan.js'
import { TransferMeter, netReader, stageProgress } from '../lib/transfer.js'
import { LOOM_PROGRESS_PREFIX, buildLoomFetchArgv, buildLoomPlanArgv, loomFetchContainer } from '../podman/argv.js'
import { imageId, inspectContainer } from '../podman/client.js'
import { checkLoomRepo, loomPackageInfo } from './catalog.js'
import { checkLoomPackage } from './packages.js'

/**
 * Installing and removing Loom packages.
 *
 * `loom-fetch` downloads over one connection, which takes hours for the tens
 * of gigabytes a package's GGUF weighs. So a fetch runs in three steps: ask
 * `loom-fetch --dry-run` what the package consists of; download its large
 * files with `hf download` (the same fast path as every GGUF download here)
 * into the model tree; then let `loom-fetch` install the package with those
 * directories as its origins, which it hard-links instead of copying and
 * checks against the card's checksums. What it still downloads itself are
 * the small program files.
 *
 * The large files land where a GGUF download would put them —
 * `<modelsDir>/<repo name>/…` — so a GGUF already there (from a llama.cpp
 * download) is not downloaded again, and one fetched for Loom serves
 * llama.cpp too. Files of the package's own repository (an MTP sidecar, say)
 * go to the job's scratch directory and live on only inside the package.
 */

/** Packages live here, below the model tree. */
export const LOOM_PACKAGES_DIR = 'loom'
/** Scratch directories of running fetches, one per job; dotted so no scan lists it. */
const SCRATCH_DIR = '.loom-fetch'
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/
const POLL_MS = 1000

/** The host PID of a running container, for its network counters; null until it runs. */
async function containerPid(name) {
  try {
    const pid = (await inspectContainer(name))?.State?.Pid
    return Number.isInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export function loomImage() {
  return `${IMAGE_REPO}:${LOOM_TAGS[0]}`
}

/** A package directory name: one plain path segment. */
export function checkPackageName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.endsWith('.')) {
    throw badRequest('Invalid package name. Allowed are letters, digits, dot, underscore and hyphen.')
  }
  return name
}

/** The directory name a package gets by default: its repository, without "-loom". */
export function defaultPackageName(repo) {
  return String(repo).split('/').pop().replace(/-loom$/i, '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 96)
}

/**
 * Where each origin's large files go, and which of them are still missing.
 *
 * Pure, for testing: `sizeOf(rel)` returns the size of a file in the tree, or
 * null when there is none. An origin from another repository goes to that
 * repository's usual directory, unless a file there has the same name but a
 * different size (another revision, or another repo of the same name) — then
 * to `<owner>__<name>`, so nothing someone else uses is overwritten. An origin
 * from the package's own repository goes to the scratch directory. Files that
 * are not origin files (the package's programs, configs, tokenizer) are left
 * to loom-fetch.
 *
 * @param {object[]} files the plan's file entries
 * @param {string} packageRepo
 * @param {string} scratch scratch directory, relative to the tree
 * @param {(rel: string) => number|null} sizeOf
 * @returns {{origin: string, repo: string, revision: string, dir: string, files: {path: string, size: number}[], missing: {path: string, size: number}[]}[]}
 */
export function planOrigins(files, packageRepo, scratch, sizeOf) {
  const groups = new Map()
  for (const file of files) {
    const m = /^@([^/]+)\//.exec(file.origin ?? '')
    // Every file of an origin, small ones too: loom-fetch looks for all of
    // them in the directory the origin points to (a split GGUF's first shard
    // is often only a few megabytes of metadata).
    if (!m || file.transport?.kind !== 'hf') continue
    const origin = m[1]
    const group = groups.get(origin) ?? { origin, repo: file.transport.repository, revision: file.transport.revision, files: [] }
    if (group.repo !== file.transport.repository) continue // one origin, one repository
    group.files.push({ path: file.transport.path, size: file.size ?? 0 })
    groups.set(origin, group)
  }
  return [...groups.values()].map((group) => {
    let candidates
    if (group.repo === packageRepo) {
      candidates = [`${scratch}/${group.origin}`]
    } else {
      const [owner, repoName] = group.repo.split('/')
      candidates = [repoName, `${owner}__${repoName}`]
    }
    const dir =
      candidates.find((c) => group.files.every((f) => {
        const size = sizeOf(`${c}/${f.path}`)
        return size === null || size === f.size
      })) ?? candidates.at(-1)
    const missing = group.files.filter((f) => sizeOf(`${dir}/${f.path}`) !== f.size)
    return { ...group, dir, missing }
  })
}

/**
 * Read loom-fetch's progress lines ("loom-fetch  Download  [##....]  12%  …
 * 3/17 files") into a short message.
 */
export function parseFetchLine(line) {
  const m = /^loom-fetch\s+(\w+)\s+(.*)$/.exec(String(line).trim())
  if (!m) return null
  const pct = /(\d+)%/.exec(m[2])?.[1]
  const files = /(\d+\/\d+) files/.exec(m[2])?.[1]
  return { phase: m[1], pct: pct ? Number(pct) : null, files: files ?? null }
}

const PHASES = { Metadata: 'is reading the package', Access: 'is checking access', Output: 'is preparing', Fetch: 'is fetching files', Download: 'is downloading programs', Transfer: 'is downloading programs', Read: 'is reading files', Verify: 'is verifying checksums', Transform: 'is unpacking programs', Install: 'is installing', Copy: 'is linking', Complete: 'is done' }

/** Phases that read the package's large files (the GGUF shards), as opposed to its small programs. */
const LARGE_FILE_PHASES = new Set(['Verify', 'Read'])

/** loom-fetch's event phases (ProgressEvent.phase) → its console labels above. */
const EVENT_PHASES = { discover: 'Metadata', destination: 'Output', access: 'Access', acquire: 'Fetch', download: 'Download', transfer: 'Transfer', read: 'Read', verify: 'Verify', transform: 'Transform', install: 'Install', copy: 'Copy', complete: 'Complete' }

/**
 * Aggregates loom-fetch's progress events (the JSON lines of
 * LOOM_FETCH_PROGRESS_PY) into one figure per phase.
 *
 * Byte counts in the events describe one file in one phase, and a phase runs
 * over several files, some in parallel. The phase's percentage is therefore
 * weighted by files when the file count is known — finished files plus the
 * fractions of those in flight — and by bytes otherwise. A new phase starts
 * from zero, which the UI shows as a new stretch with its own label.
 */
export class LoomFetchProgress {
  /**
   * @param {{expectedBytes?: number}} [opts] bytes of the package's large
   *        files, known from the plan: loom-fetch announces a file's size only
   *        when it starts on it, so a phase's byte total would otherwise grow
   *        as it goes and its percentage fall back.
   */
  constructor({ expectedBytes = 0 } = {}) {
    this.phase = null
    this.paths = new Map()
    this.files = null
    this.events = 0
    this.expectedBytes = expectedBytes
    this.floor = 0
  }

  /** @param {object} event one decoded JSON line */
  push(event) {
    if (!event || typeof event.phase !== 'string') return false
    this.events += 1
    const phase = EVENT_PHASES[event.phase] ?? event.phase
    if (phase !== this.phase) {
      this.phase = phase
      this.paths = new Map()
      this.files = null
      this.floor = 0
    }
    if (Number.isFinite(event.total_files)) {
      this.files = { done: Number.isFinite(event.completed_files) ? event.completed_files : 0, total: event.total_files }
    }
    if (Number.isFinite(event.completed_bytes)) {
      this.paths.set(event.path ?? '', {
        done: event.completed_bytes,
        total: Number.isFinite(event.total_bytes) ? event.total_bytes : null,
      })
    }
    return true
  }

  /** `{phase, label, pct, done, total, files}` for the current phase. */
  snapshot() {
    let done = 0
    let total = 0
    let known = true
    let inFlight = 0
    for (const p of this.paths.values()) {
      done += p.done
      if (p.total === null) known = false
      else {
        total += p.total
        if (p.done < p.total && p.total > 0) inFlight += p.done / p.total
      }
    }
    let pct = null
    if (this.files?.total) {
      pct = Math.min(100, Math.floor(((Math.min(this.files.done, this.files.total) + inFlight) / this.files.total) * 100))
      if (this.files.done >= this.files.total) pct = 100
    } else if (known && total > 0) {
      // The phases that run over the large files are measured against what the
      // plan says they weigh, if that is more than has been announced so far.
      const against = LARGE_FILE_PHASES.has(this.phase) && this.expectedBytes > total ? this.expectedBytes : total
      pct = Math.min(100, Math.floor((done / against) * 100))
      total = against
    }
    // Never backwards within a phase.
    if (pct !== null) {
      pct = Math.max(pct, this.floor)
      this.floor = pct
    }
    return {
      phase: this.phase,
      label: PHASES[this.phase] ?? this.phase,
      pct,
      done: this.paths.size ? done : null,
      total: this.paths.size && known ? total : null,
      files: this.files,
    }
  }
}

export function sizeOfIn(root) {
  return (rel) => {
    try {
      const stat = fs.statSync(path.join(root, rel))
      return stat.isFile() ? stat.size : null
    } catch {
      return null
    }
  }
}

/** A token file for one job, or null without a token. */
export function writeTokenFile(ctx, jobKey) {
  const token = ctx.config.data.hfToken
  if (!token) return null
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = path.join(stateDir, `loom-fetch-${jobKey}.token`)
  fs.writeFileSync(file, token, { mode: 0o600 })
  return file
}

export async function plan(image, repo, preset, tokenFile) {
  const { code, stdout, stderr } = await run('podman', buildLoomPlanArgv({ image, repo, preset, tokenFile }), {
    timeoutMs: 120_000,
    allowFailure: true,
  })
  if (code !== 0) {
    const last = (stderr || stdout).trim().split('\n').pop() ?? ''
    if (/preset: select explicitly/.test(last)) throw badRequest('The package has several presets. Choose one.')
    throw new AppError(502, 'loom_plan_failed', `loom-fetch could not read the package: ${last.replace(/^loom-fetch:\s*/, '')}`)
  }
  try {
    return JSON.parse(stdout)
  } catch {
    throw new AppError(502, 'loom_plan_failed', 'loom-fetch returned no readable plan.')
  }
}

/** The unfinished fetch of this package directory, if any. */
export function runningFetch(ctx, output) {
  return ctx.jobs.list({ type: 'loom-fetch' }).find((j) => !JOB_FINISHED_STATUS.includes(j.status) && j.meta?.output === output)
}

/**
 * Start installing a package as a job.
 *
 * Everything that can be decided before the first byte is: the repository is
 * loom-fun's, the package is a text model (the only kind a Loom server here
 * serves), the target directory is free, the image and the hf CLI are there,
 * and the large files that are still missing fit on the disk.
 *
 * @param {object} ctx
 * @param {{repo: string, preset?: string, name?: string}} req
 */
export async function startLoomFetch(ctx, { repo, preset = '', name = '' }) {
  checkLoomRepo(repo)
  const pkgName = checkPackageName(name || defaultPackageName(repo))
  const output = `${LOOM_PACKAGES_DIR}/${pkgName}`
  const modelsDir = ctx.settings.modelsDir
  const outputAbs = safeResolve(modelsDir, output)
  if (fs.existsSync(outputAbs)) throw conflict(`Something already exists at ${output}. Choose another name or delete it first.`)
  const busy = runningFetch(ctx, output)
  if (busy) throw conflict(`${output} is already being downloaded.`, { jobId: busy.id })

  const info = await loomPackageInfo(ctx.config.data.hfToken || '', repo)
  if (!info.text) {
    throw badRequest(`${repo} is not a text model (${info.kinds.join(', ') || 'unknown'}); a Loom server here serves text models only.`)
  }
  if (preset && !info.presets.some((p) => p.name === preset)) {
    throw badRequest(`The package has no preset “${preset}” for Strix Halo. Available: ${info.presets.map((p) => p.name).join(', ')}.`)
  }
  if (!preset && info.presets.length > 1) {
    throw badRequest(`The package has several presets (${info.presets.map((p) => p.name).join(', ')}). Choose one.`)
  }
  // The card may list presets for other GPUs too (left out above); loom-fetch
  // still wants a choice then, so the one Strix Halo preset is named.
  if (!preset && info.presets.length === 1) preset = info.presets[0].name
  const image = loomImage()
  if (!(await imageId(image))) throw failedDependency(`The image ${image} is not present locally. Pull it first under “Images”.`)
  if (!(await which('hf', ['--version'])).available) {
    throw failedDependency('The Hugging Face CLI (hf) was not found; it downloads the large files of a Loom package.')
  }

  const jobKey = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const scratch = `${SCRATCH_DIR}/${jobKey}`
  const tokenFile = writeTokenFile(ctx, jobKey)
  let origins
  try {
    const planned = await plan(image, repo, preset, tokenFile)
    origins = planOrigins(planned.files ?? [], repo, scratch, sizeOfIn(modelsDir))
  } catch (err) {
    if (tokenFile) fs.rmSync(tokenFile, { force: true })
    throw err
  }
  const missingBytes = origins.reduce((sum, o) => sum + o.missing.reduce((s, f) => s + f.size, 0), 0)
  const reusedBytes = origins.reduce((sum, o) => sum + o.files.reduce((s, f) => s + f.size, 0), 0) - missingBytes
  const disk = await diskUsage(modelsDir)
  if (disk.freeBytes != null && missingBytes > disk.freeBytes) {
    if (tokenFile) fs.rmSync(tokenFile, { force: true })
    throw failedDependency(`Not enough space: ${gib(missingBytes)} needed, ${gib(disk.freeBytes)} free.`)
  }

  return ctx.jobs.start(
    {
      type: 'loom-fetch',
      lane: 'model-download',
      title: `Loom package ${repo}${preset ? `:${preset}` : ''} → ${output} (${gib(missingBytes)} to download)`,
      meta: { repo, preset, output, missingBytes, reusedBytes, origins: origins.map((o) => ({ origin: o.origin, repo: o.repo, dir: o.dir, missing: o.missing.length })) },
    },
    (jobCtx) => runFetch(ctx, jobCtx, { repo, preset, output, outputAbs, origins, scratch, jobKey, image, tokenFile }),
  )
}

export function gib(bytes) {
  return `${(bytes / 2 ** 30).toFixed(1)} GiB`
}

/**
 * Download what each origin still misses with hf download. Returns false when
 * the job was cancelled meanwhile.
 */
export async function prefetchOrigins(ctx, jobCtx, origins, { step = null } = {}) {
  const { appendLog, setMessage, signal } = jobCtx
  // One bar through all origins: each download reports against the sum.
  const grandTotal = origins.reduce((sum, o) => sum + o.missing.reduce((s, f) => s + f.size, 0), 0)
  let offset = 0
  for (const origin of origins) {
    if (origin.missing.length === 0) {
      appendLog(`${origin.origin}: all files are already in ${origin.dir} — nothing to download.`)
      continue
    }
    const totalBytes = origin.missing.reduce((s, f) => s + f.size, 0)
    appendLog(`${origin.origin}: ${origin.missing.length} file(s), ${gib(totalBytes)} from ${origin.repo} → ${origin.dir}`)
    const targetDir = safeResolve(ctx.settings.modelsDir, origin.dir)
    fs.mkdirSync(targetDir, { recursive: true })
    const result = await runDownload(
      ctx,
      { ...jobCtx, setMessage: () => setMessage(`Downloading ${origin.missing.length} file(s) from ${origin.repo}…`) },
      {
        repo: origin.repo,
        revision: origin.revision,
        includes: origin.missing.map((f) => f.path),
        targetDir,
        totalBytes,
        selected: origin.missing,
        offset,
        grandTotal,
        step,
      },
    )
    if (result?.cancelled || signal.aborted) return false
    offset += totalBytes
  }
  return true
}

/**
 * Run loom-fetch to install a package from origin directories in the tree.
 * Returns false when the job was cancelled meanwhile.
 *
 * @param {object} ctx
 * @param {object} jobCtx
 * @param {{image: string, repo: string, preset: string, output: string, origins: Record<string,string>, scratch: string, jobKey: string, tokenFile: string|null, noVerify?: boolean}} p
 */
export async function installWithLoomFetch(ctx, jobCtx, p) {
  const { appendLog, setMessage, setProgress, onCancel, signal } = jobCtx
  const modelsDir = ctx.settings.modelsDir
  const step = p.step ?? null
  setMessage('loom-fetch is installing the package…')
  setProgress(stageProgress({ step, phase: 'loom-fetch startet' }))
  const name = loomFetchContainer(p.jobKey)
  const argv = buildLoomFetchArgv({ ...p, modelsDir, name })
  fs.mkdirSync(safeResolve(modelsDir, p.scratch), { recursive: true })
  appendLog(`loom-fetch ${p.repo}${p.preset ? `:${p.preset}` : ''} → ${p.output}`)

  // The events (JSON lines from the wrapper) are the source; the console
  // lines are the fallback when the wrapper could not hook in. Either way the
  // meter adds the container's network rate, and `activeAt` moves with every
  // event — a checksum pass over 30 GB writes nothing and receives nothing,
  // but it reports.
  const events = new LoomFetchProgress({ expectedBytes: p.expectedBytes ?? 0 })
  const meter = new TransferMeter({ netScope: 'container', step })
  let readNet = null
  let lastPhase = ''
  let lastError = ''
  let consoleFallback = { pct: null, phase: null, files: null }
  let ended = false

  const report = () => {
    if (ended || signal.aborted) return
    const e = events.events ? events.snapshot() : null
    const phase = e?.phase ?? consoleFallback.phase
    const label = e ? e.label : phase ? (PHASES[phase] ?? phase) : null
    meter.phase = label ? `loom-fetch ${label}` : 'loom-fetch'
    meter.files = e?.files ?? consoleFallback.files
    const base = meter.snapshot()
    setProgress({
      ...base,
      pct: e ? e.pct : consoleFallback.pct,
      done: e?.done ?? null,
      total: e?.total ?? null,
      rate: null,
      eta: null,
    })
  }
  const touch = () => meter.touch()

  const code = await new Promise((resolve, reject) => {
    const child = stream('podman', argv, {
      onStderr: (raw) => {
        const line = raw.trim()
        if (line.startsWith(LOOM_PROGRESS_PREFIX)) {
          try {
            if (events.push(JSON.parse(line.slice(LOOM_PROGRESS_PREFIX.length)))) {
              touch()
              const phase = events.phase
              if (phase !== lastPhase) {
                lastPhase = phase
                setMessage(`loom-fetch ${PHASES[phase] ?? phase}`)
              }
            }
          } catch {
            /* a torn line; the next one carries the state */
          }
          return
        }
        if (line.startsWith('shx-progress-unavailable')) {
          appendLog('Note: loom-fetch reports its progress only coarsely (every 30 s).')
          return
        }
        if (/^loom-fetch:/.test(line)) lastError = line
        const parsed = parseFetchLine(line)
        if (!parsed) {
          if (line) appendLog(line)
          return
        }
        if (parsed.phase !== consoleFallback.phase) appendLog(line)
        if (!events.events) {
          touch()
          const [doneFiles, totalFiles] = (parsed.files ?? '').split('/').map(Number)
          consoleFallback = {
            pct: parsed.pct,
            phase: parsed.phase,
            files: Number.isFinite(totalFiles) ? { done: doneFiles, total: totalFiles } : null,
          }
          setMessage(`loom-fetch ${PHASES[parsed.phase] ?? parsed.phase}${parsed.files ? ` (${parsed.files} files)` : ''}`)
        } else {
          consoleFallback.phase = parsed.phase
        }
      },
      onExit: (exitCode) => {
        ended = true
        resolve(exitCode)
      },
    })
    child.on('error', (err) => {
      ended = true
      reject(err)
    })
    onCancel(() => {
      run('podman', ['kill', name], { allowFailure: true, timeoutMs: 15_000 }).catch(() => {})
    })
    // Once a second: the network counters of the container's namespace, and a
    // report, so the UI's "last activity" stays honest between events.
    const timer = setInterval(async () => {
      if (ended) return clearInterval(timer)
      if (!readNet) {
        const pid = await containerPid(name)
        if (pid) readNet = netReader(pid)
      }
      meter.sample({ net: readNet ? await readNet() : null })
      report()
    }, POLL_MS)
    timer.unref?.()
  })
  if (signal.aborted) return false
  if (code !== 0) {
    if (lastError) appendLog(lastError)
    throw new AppError(502, 'loom_fetch_failed', `loom-fetch ended with code ${code}${lastError ? `: ${lastError.replace(/^loom-fetch:\s*/, '')}` : ''}.`)
  }
  checkLoomPackage(modelsDir, p.output, '', { anyPreset: true })
  return true
}

async function runFetch(ctx, jobCtx, p) {
  const modelsDir = ctx.settings.modelsDir
  let ok = false
  // Two stretches with their own bars: the large files (bytes), then
  // loom-fetch's install (its phases). Without anything to download the first
  // one is skipped and the install is the only step.
  const downloading = p.origins.some((o) => o.missing.length > 0)
  const count = downloading ? 2 : 1
  try {
    if (downloading) {
      const step = { index: 1, count, label: 'Downloading large files' }
      if (!(await prefetchOrigins(ctx, jobCtx, p.origins, { step }))) return { cancelled: true }
    }
    const step = { index: count, count, label: 'Installing package' }
    const installed = await installWithLoomFetch(ctx, jobCtx, {
      image: p.image,
      repo: p.repo,
      preset: p.preset,
      output: p.output,
      origins: Object.fromEntries(p.origins.map((o) => [o.origin, o.dir])),
      scratch: p.scratch,
      jobKey: p.jobKey,
      tokenFile: p.tokenFile,
      step,
      expectedBytes: p.origins.reduce((sum, o) => sum + o.files.reduce((s, f) => s + (f.size ?? 0), 0), 0),
    })
    if (!installed) return { cancelled: true }
    ok = true
    jobCtx.setProgress({ ...stageProgress({ pct: 100, step, phase: 'done' }), eta: 0 })
    jobCtx.appendLog(`Done: ${p.output}.`)
    return { output: p.output }
  } finally {
    fs.rmSync(safeResolve(modelsDir, p.scratch), { recursive: true, force: true })
    if (p.tokenFile) fs.rmSync(p.tokenFile, { force: true })
    // A half-installed package would be listed and fail at start; the large
    // files stay in the tree, so a retry does not download them again.
    if (!ok) fs.rmSync(p.outputAbs, { recursive: true, force: true })
    invalidateModelCache()
  }
}

/**
 * Remove an installed package.
 *
 * Refused while a Loom server uses it — running or stopped, since a stopped
 * one would fail on its next start — or while it is being fetched. Files the
 * package shares with the GGUF tree (hard links) stay there; only the
 * package's own links go.
 *
 * @param {object} ctx
 * @param {string} rel package directory, relative to the tree
 * @param {{name: string, engine: string, modelPath: string|null}[]} servers
 */
export function deleteLoomPackage(ctx, rel, servers) {
  const pkg = checkLoomPackage(ctx.settings.modelsDir, rel, '', { anyPreset: true })
  const users = servers.filter((s) => s.engine === 'loom' && s.modelPath === pkg.rel).map((s) => s.name)
  if (users.length) {
    throw conflict(`The package is used by ${users.join(', ')}. Remove the server first.`, { servers: users })
  }
  if (runningFetch(ctx, pkg.rel)) throw conflict('The package is being downloaded right now.')
  const abs = safeResolve(ctx.settings.modelsDir, pkg.rel)
  if (path.resolve(abs) === path.resolve(ctx.settings.modelsDir)) throw badRequest('The models directory itself is not deleted.')
  fs.rmSync(abs, { recursive: true, force: true })
  invalidateModelCache()
  log.info(`Loom package ${pkg.rel} deleted.`)
  return { removed: pkg.rel }
}
