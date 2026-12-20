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
import { buildLoomFetchArgv, buildLoomPlanArgv, loomFetchContainer } from '../podman/argv.js'
import { imageId } from '../podman/client.js'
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

export function loomImage() {
  return `${IMAGE_REPO}:${LOOM_TAGS[0]}`
}

/** A package directory name: one plain path segment. */
export function checkPackageName(name) {
  if (typeof name !== 'string' || !NAME_RE.test(name) || name.endsWith('.')) {
    throw badRequest('Ungültiger Paketname. Erlaubt sind Buchstaben, Ziffern, Punkt, Unterstrich und Bindestrich.')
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

const PHASES = { Metadata: 'liest das Paket', Access: 'prüft den Zugriff', Output: 'bereitet vor', Fetch: 'holt Dateien', Download: 'lädt Programme', Verify: 'prüft Prüfsummen', Install: 'installiert', Copy: 'verlinkt', Complete: 'fertig' }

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
    if (/preset: select explicitly/.test(last)) throw badRequest('Das Paket hat mehrere Presets. Bitte eines wählen.')
    throw new AppError(502, 'loom_plan_failed', `loom-fetch konnte das Paket nicht lesen: ${last.replace(/^loom-fetch:\s*/, '')}`)
  }
  try {
    return JSON.parse(stdout)
  } catch {
    throw new AppError(502, 'loom_plan_failed', 'loom-fetch lieferte keinen lesbaren Plan.')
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
  if (fs.existsSync(outputAbs)) throw conflict(`Unter ${output} liegt schon etwas. Wähle einen anderen Namen oder lösche es zuerst.`)
  const busy = runningFetch(ctx, output)
  if (busy) throw conflict(`${output} wird bereits geholt.`, { jobId: busy.id })

  const info = await loomPackageInfo(ctx.config.data.hfToken || '', repo)
  if (!info.text) {
    throw badRequest(`${repo} ist kein Textmodell (${info.kinds.join(', ') || 'unbekannt'}); ein Loom-Server hier bedient nur Textmodelle.`)
  }
  if (preset && !info.presets.some((p) => p.name === preset)) {
    throw badRequest(`Das Paket hat kein Preset '${preset}' für den Strix Halo. Vorhanden: ${info.presets.map((p) => p.name).join(', ')}.`)
  }
  if (!preset && info.presets.length > 1) {
    throw badRequest(`Das Paket hat mehrere Presets (${info.presets.map((p) => p.name).join(', ')}). Bitte eines wählen.`)
  }
  // The card may list presets for other GPUs too (left out above); loom-fetch
  // still wants a choice then, so the one Strix Halo preset is named.
  if (!preset && info.presets.length === 1) preset = info.presets[0].name
  const image = loomImage()
  if (!(await imageId(image))) throw failedDependency(`Das Image ${image} liegt nicht lokal vor. Lade es zuerst unter „Images“.`)
  if (!(await which('hf', ['--version'])).available) {
    throw failedDependency('Die Hugging-Face-CLI (hf) wurde nicht gefunden; sie lädt die großen Dateien eines Loom-Pakets.')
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
    throw failedDependency(`Zu wenig Platz: benötigt werden ${gib(missingBytes)}, frei sind ${gib(disk.freeBytes)}.`)
  }

  return ctx.jobs.start(
    {
      type: 'loom-fetch',
      lane: 'model-download',
      title: `Loom-Paket ${repo}${preset ? `:${preset}` : ''} → ${output} (${gib(missingBytes)} zu laden)`,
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
export async function prefetchOrigins(ctx, jobCtx, origins) {
  const { appendLog, signal } = jobCtx
  for (const origin of origins) {
    if (origin.missing.length === 0) {
      appendLog(`${origin.origin}: alle Dateien liegen schon unter ${origin.dir} — nichts zu laden.`)
      continue
    }
    const totalBytes = origin.missing.reduce((s, f) => s + f.size, 0)
    appendLog(`${origin.origin}: ${origin.missing.length} Datei(en), ${gib(totalBytes)} aus ${origin.repo} → ${origin.dir}`)
    const targetDir = safeResolve(ctx.settings.modelsDir, origin.dir)
    fs.mkdirSync(targetDir, { recursive: true })
    const result = await runDownload(ctx, jobCtx, {
      repo: origin.repo,
      revision: origin.revision,
      includes: origin.missing.map((f) => f.path),
      targetDir,
      totalBytes,
      selected: origin.missing,
    })
    if (result?.cancelled || signal.aborted) return false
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
  setMessage('loom-fetch installiert das Paket …')
  setProgress({ pct: null, done: null, total: null, rate: null, eta: null })
  const name = loomFetchContainer(p.jobKey)
  const argv = buildLoomFetchArgv({ ...p, modelsDir, name })
  fs.mkdirSync(safeResolve(modelsDir, p.scratch), { recursive: true })
  appendLog(`loom-fetch ${p.repo}${p.preset ? `:${p.preset}` : ''} → ${p.output}`)
  let lastPhase = ''
  let lastError = ''
  const code = await new Promise((resolve, reject) => {
    const child = stream('podman', argv, {
      onStderr: (line) => {
        if (/^loom-fetch:/.test(line.trim())) lastError = line.trim()
        const parsed = parseFetchLine(line)
        if (!parsed) return
        if (parsed.phase !== lastPhase) appendLog(line.trim())
        lastPhase = parsed.phase
        setMessage(`loom-fetch ${PHASES[parsed.phase] ?? parsed.phase}${parsed.files ? ` (${parsed.files} Dateien)` : ''}`)
        if (parsed.pct !== null) setProgress({ pct: parsed.pct, done: null, total: null, rate: null, eta: null })
      },
      onExit: (exitCode) => resolve(exitCode),
    })
    child.on('error', reject)
    onCancel(() => {
      run('podman', ['kill', name], { allowFailure: true, timeoutMs: 15_000 }).catch(() => {})
    })
  })
  if (signal.aborted) return false
  if (code !== 0) {
    if (lastError) appendLog(lastError)
    throw new AppError(502, 'loom_fetch_failed', `loom-fetch endete mit Code ${code}${lastError ? `: ${lastError.replace(/^loom-fetch:\s*/, '')}` : ''}.`)
  }
  checkLoomPackage(modelsDir, p.output, '', { anyPreset: true })
  return true
}

async function runFetch(ctx, jobCtx, p) {
  const modelsDir = ctx.settings.modelsDir
  let ok = false
  try {
    if (!(await prefetchOrigins(ctx, jobCtx, p.origins))) return { cancelled: true }
    const installed = await installWithLoomFetch(ctx, jobCtx, {
      image: p.image,
      repo: p.repo,
      preset: p.preset,
      output: p.output,
      origins: Object.fromEntries(p.origins.map((o) => [o.origin, o.dir])),
      scratch: p.scratch,
      jobKey: p.jobKey,
      tokenFile: p.tokenFile,
    })
    if (!installed) return { cancelled: true }
    ok = true
    jobCtx.setProgress({ pct: 100, done: null, total: null, rate: null, eta: 0 })
    jobCtx.appendLog(`Fertig: ${p.output}.`)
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
    throw conflict(`Das Paket wird von ${users.join(', ')} benutzt. Entferne den Server zuerst.`, { servers: users })
  }
  if (runningFetch(ctx, pkg.rel)) throw conflict('Das Paket wird gerade geholt.')
  const abs = safeResolve(ctx.settings.modelsDir, pkg.rel)
  if (path.resolve(abs) === path.resolve(ctx.settings.modelsDir)) throw badRequest('Das Modellverzeichnis selbst wird nicht gelöscht.')
  fs.rmSync(abs, { recursive: true, force: true })
  invalidateModelCache()
  log.info(`Loom-Paket ${pkg.rel} gelöscht.`)
  return { removed: pkg.rel }
}
