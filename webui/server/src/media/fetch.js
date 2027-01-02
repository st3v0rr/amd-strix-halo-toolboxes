import path from 'node:path'

import { JOB_FINISHED_STATUS, MEDIA_CONTAINER_MODELS_DIR } from '../../../shared/constants.js'
import { AppError, badRequest, conflict, failedDependency, notFound } from '../lib/errors.js'
import { run } from '../lib/exec.js'
import { log } from '../lib/log.js'
import { TransferMeter, netReader, newestPartialBytes, treeBytes } from '../lib/transfer.js'
import { MEDIA_FETCH_LABEL, buildMediaFetchArgv, mediaFetchContainer } from '../podman/argv.js'
import { createVerified, imageId, inspectContainer, removeContainer, streamVerifiedContainer } from '../podman/client.js'
import { assertMediaImageAllowed, ensureMediaDir, pinMediaDir, verifyMediaMounts } from './config.js'
import { invalidateMediaInventory, mediaInventory } from './models.js'
import { MediaFetchProgress } from './progress.js'

const POLL_MS = 1000
/** How long a cancelled fetch gets to stop before its container is removed by force. */
const CANCEL_GRACE_MS = 10_000
/** Its own lane, one wide (context.js): two fetches would share the CLI's staging directory. */
export const MEDIA_FETCH_LANE = 'media-fetch'

/**
 * A fetch being prepared, per job manager. Taken synchronously before the
 * first await and held until the job is registered — without it two requests
 * arriving together both pass the "nothing running" check while the first is
 * still waiting on podman.
 */
const reserved = new WeakSet()

/**
 * A removal in progress, per job manager. Fetch and removal exclude each
 * other: a removal clears the fetch's staging directory, and a fetch must not
 * write files a removal is deciding about.
 */
const removing = new WeakSet()

/** Whether a fetch is running or being prepared; a removal must wait for it. */
export function mediaFetchBusy(ctx) {
  return activeFetch(ctx) ?? (reserved.has(ctx.jobs) ? { title: null, id: null } : null)
}

/**
 * Hold the model tree for a removal: refused while a fetch runs or is being
 * prepared, and no fetch starts until `fn` has finished.
 */
export async function withMediaTreeForRemoval(ctx, fn) {
  const running = mediaFetchBusy(ctx)
  if (running) {
    throw conflict(
      `Es läuft ein Download für die Media API${running.title ? ` (${running.title})` : ''} — löschen geht erst danach.`,
      running.id ? { jobId: running.id } : undefined,
    )
  }
  if (removing.has(ctx.jobs)) throw conflict('Es wird bereits ein Media-API-Modell gelöscht.')
  removing.add(ctx.jobs)
  try {
    return await fn()
  } finally {
    removing.delete(ctx.jobs)
  }
}

/** The unfinished fetch job, if any. There is only ever one. */
function activeFetch(ctx) {
  return ctx.jobs
    .list({ type: 'media-model-fetch' })
    .find((j) => !JOB_FINISHED_STATUS.includes(j.status))
}

/**
 * Fetch what a profile needs by running the image's own `media-api-models
 * fetch` in a throwaway container.
 *
 * The CLI knows the pinned revisions, the target paths and the include
 * patterns — this side only decides which profile. The request is checked
 * against the inventory of the *saved* settings, and the fetch then runs with
 * exactly that inventory's image and model tree, so what was validated is what
 * gets written — also while a container still runs on older settings.
 *
 * @param {object} ctx
 * @param {{model: string, profile?: string, task?: string}} request
 */
export async function startMediaFetch(ctx, request) {
  const running = activeFetch(ctx)
  if (running || reserved.has(ctx.jobs)) {
    throw conflict(
      `Es läuft bereits ein Download für die Media API${running ? ` (${running.title})` : ''}.`,
      running ? { jobId: running.id } : undefined,
    )
  }
  if (removing.has(ctx.jobs)) {
    throw conflict('Gerade wird ein Media-API-Modell gelöscht; der Download kann gleich danach starten.')
  }
  reserved.add(ctx.jobs)
  try {
    return await prepareFetch(ctx, request)
  } finally {
    reserved.delete(ctx.jobs)
  }
}

async function prepareFetch(ctx, { model, profile, task }) {
  assertMediaImageAllowed(ctx, ctx.media.data.image)
  // Only the curated models are in the inventory, so only they can be fetched.
  const inventory = await mediaInventory(ctx, { force: true })
  const entry = inventory.models.find((m) => m.id === model)
  if (!entry) {
    throw notFound(
      `Kein Modell '${model}' zum Laden. Vorhanden: ${inventory.models.map((m) => m.id).join(', ') || 'keins'}.`,
    )
  }
  const chosen = entry.profiles.find((p) => p.id === (profile || entry.default_profile))
  if (!chosen) {
    throw notFound(
      `${entry.label} hat kein Profil '${profile}'. Vorhanden: ${entry.profiles.map((p) => p.id).join(', ')}.`,
    )
  }
  if (chosen.status === 'unsupported') {
    throw badRequest(`${entry.label} · ${chosen.label} ist nicht nutzbar: ${chosen.reason ?? 'nicht unterstützt'}`)
  }
  if (task && !chosen.tasks.includes(task)) {
    throw badRequest(`${entry.label} · ${chosen.label} kann '${task}' nicht. Möglich: ${chosen.tasks.join(', ')}.`)
  }
  const complete = task ? chosen.tasks_available?.[task] : chosen.available
  if (complete) {
    throw conflict(`${entry.label} · ${chosen.label} ist bereits vollständig.`)
  }
  if (chosen.downloadable === false) {
    throw failedDependency(
      `Für ${entry.label} · ${chosen.label} fehlt eine Datei ohne Download-Quelle; sie muss von Hand ins Modellverzeichnis.`,
    )
  }
  if (!(await imageId(inventory.image))) {
    throw failedDependency(`Das Image ${inventory.image} liegt nicht lokal vor. Lade es zuerst unter „Images“.`)
  }
  ensureMediaDir('Das Modellverzeichnis', inventory.modelsDir, 0o755)

  const params = {
    image: inventory.image,
    modelsDir: inventory.modelsDir,
    model: entry.id,
    profile: chosen.id,
    task: task || undefined,
  }
  // Synchronous from here: the job is registered before the reservation goes.
  return ctx.jobs.start(
    {
      type: 'media-model-fetch',
      lane: MEDIA_FETCH_LANE,
      title: `Media API: ${entry.label} · ${chosen.label}${task ? ` (${task})` : ''}`,
      meta: {
        model: entry.id,
        profile: chosen.id,
        task: task || null,
        image: inventory.image,
        modelsDir: inventory.modelsDir,
        label: `${entry.label} · ${chosen.label}`,
        estimatedMemoryGb: chosen.estimated_memory_gb,
      },
    },
    (jobCtx) => runMediaFetch(ctx, jobCtx, params),
  )
}

/** Remove fetch containers a crashed or restarted process left behind. Only ours carry the label. */
async function removeOrphans() {
  const { stdout } = await run(
    'podman',
    ['ps', '-a', '--filter', `label=${MEDIA_FETCH_LABEL}=true`, '--format', '{{.Names}}'],
    { timeoutMs: 30_000, allowFailure: true },
  )
  for (const name of stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
    await run('podman', ['rm', '-f', name], { timeoutMs: 30_000, allowFailure: true })
  }
}

function runMediaFetch(ctx, { job, setProgress, appendLog, setMessage, onCancel, signal }, params) {
  const progress = new MediaFetchProgress()
  const meter = new TransferMeter({ netScope: 'container', netProgress: true })
  const name = mediaFetchContainer(job.id)
  /** Host path of the model tree once pinned, for measuring on disk. */
  let hostModelsDir = null
  let readNet = null
  /** Bytes already complete in a directory entry when its fetch began. */
  const baselines = new Map()
  let child = null
  let killTimer = null

  // Registered before anything runs, so there is no moment with a process
  // and no handler for it. The forced removal names this job's container
  // only — it can never hit a later fetch.
  onCancel(() => {
    log.info(`Media-API-Download ${params.model}/${params.profile} wird abgebrochen.`)
    child?.kill('SIGTERM')
    killTimer = setTimeout(() => {
      run('podman', ['rm', '-f', name], { timeoutMs: 30_000, allowFailure: true }).catch(() => {})
    }, CANCEL_GRACE_MS)
    killTimer.unref?.()
  })

  return new Promise((resolve, reject) => {
    let timer = null
    let settled = false

    let sampling = false
    const tick = async () => {
      if (sampling || settled) return
      sampling = true
      try {
        await measureCurrent()
        if (!readNet && child) {
          const pid = (await inspectContainer(id))?.State?.Pid
          if (Number.isInteger(pid) && pid > 0) readNet = netReader(pid)
        }
        const snap = progress.snapshot()
        meter.total = snap.total
        meter.files = snap.files
        const current = progress.currentEntry()
        meter.phase = current ? `${snap.files.done + 1}/${snap.files.total}: ${current.path}` : null
        meter.sample({ done: snap.done, net: readNet ? await readNet() : null })
        // With byte totals the meter's figure (disk, or received ahead of it);
        // without, the plan's entry count is all there is.
        const out = meter.snapshot()
        if (!settled) setProgress(snap.total !== null ? out : { ...out, pct: snap.pct })
      } catch (err) {
        log.debug(`Media-Download-Fortschritt nicht messbar: ${err.message}`)
      } finally {
        sampling = false
      }
    }

    // The current entry's bytes on disk: a file lands as a huggingface_hub
    // partial in the staging directory (the one written to last), a directory
    // grows in place — minus what was complete in it before.
    const measureCurrent = async () => {
      const current = progress.currentEntry()
      if (!current || !hostModelsDir) return
      if (current.kind === 'dir') {
        const target = path.join(hostModelsDir, current.path)
        if (!baselines.has(current.path)) baselines.set(current.path, (await treeBytes(target)).complete)
        const now = await treeBytes(target)
        progress.setMeasured(Math.max(0, now.complete + now.partial - baselines.get(current.path)))
      } else {
        const stage = path.join(hostModelsDir, '.stage', '.cache', 'huggingface', 'download')
        progress.setMeasured(await newestPartialBytes(stage, (current.startedAt ?? 0) - 5000))
      }
    }
    let id = null

    const finish = (fn) => {
      if (settled) return
      settled = true
      clearInterval(timer)
      // The token copy goes whatever happened; a cancelled fetch's container
      // still gets its forced removal if it has not exited yet.
      if (child === null || child.exitCode !== null || child.signalCode !== null) clearTimeout(killTimer)
      ctx.mediaSecrets.removeFetchToken(job.id)
      invalidateMediaInventory()
      fn()
    }

    const begin = async () => {
      await removeOrphans()
      ctx.mediaSecrets.removeFetchTokens()
      if (signal.aborted) {
        finish(() => resolve({ cancelled: true }))
        return
      }
      assertMediaImageAllowed(ctx, params.image)
      const pin = {
        ...pinMediaDir('Das Modellverzeichnis', params.modelsDir, 0o755),
        destination: MEDIA_CONTAINER_MODELS_DIR,
      }
      const modelsDir = pin.path
      hostModelsDir = modelsDir
      const token = ctx.config.data.hfToken || ''
      const tokenFile = token ? ctx.mediaSecrets.writeFetchToken(job.id, token) : null
      const argv = buildMediaFetchArgv({
        ...params,
        modelsDir,
        name,
        tokenFile,
        disableXet: Boolean(ctx.settings.disableXet),
      })
      appendLog(
        `media-api-models fetch ${params.model} --profile ${params.profile}${params.task ? ` --task ${params.task}` : ''} → ${modelsDir}`,
      )
      setMessage('Download startet …')

      const verify = (mounts) => verifyMediaMounts(mounts, [pin])
      id = await createVerified(argv, verify)
      if (signal.aborted) {
        await removeContainer(id, { force: true })
        finish(() => resolve({ cancelled: true }))
        return
      }
      child = await streamVerifiedContainer(id, verify, {
        onStdout: (line) => {
          const event = progress.line(line)
          if (!event) {
            if (line.trim()) appendLog(line)
            return
          }
          if (event.event === 'plan') {
            const count = progress.files.length
            appendLog(`${count} Eintrag/Einträge zu laden${progress.totalBytes !== null ? `, ${progress.totalBytes} Bytes` : ''}.`)
          } else if (event.event === 'file') {
            setMessage(`${event.index + 1}/${event.count}: ${event.path}`)
            appendLog(`→ ${event.path}`)
          } else if (event.event === 'fetched') {
            appendLog(`✓ ${event.path}`)
          } else if (event.event === 'error') {
            appendLog(`Fehler: ${event.message}`)
          }
          tick()
        },
        onStderr: (line) => {
          progress.stderr(line)
          if (line.trim()) appendLog(line)
        },
        onExit: (code, sig) => {
          if (signal.aborted) {
            appendLog('Abgebrochen. Teilweise geladene Dateien bleiben liegen; „Fortsetzen“ macht dort weiter.')
            finish(() => resolve({ cancelled: true }))
            return
          }
          if (code === 0 && progress.fetched) {
            const snap = progress.snapshot()
            meter.files = snap.files
            meter.phase = null
            meter.sample({ done: snap.done })
            setProgress({ ...meter.snapshot(), pct: 100, rate: null, eta: 0 })
            setMessage('Alle Dateien geladen.')
            finish(() => resolve({ model: params.model, profile: params.profile, fetched: progress.fetched }))
            return
          }
          const reason = progress.error ?? `media-api-models fetch endete mit Status ${code}${sig ? ` (${sig})` : ''}`
          finish(() => reject(new AppError(502, 'fetch_failed', `${reason}. Details stehen im Job-Log.`)))
        },
      })
      child.on('error', (err) =>
        finish(() => reject(new AppError(500, 'fetch_failed', `podman konnte nicht gestartet werden: ${err.message}`))),
      )
      // A cancel that arrived while the process was being started.
      if (signal.aborted) child.kill('SIGTERM')

      timer = setInterval(tick, POLL_MS)
      timer.unref?.()
    }

    begin().catch((err) => finish(() => reject(err)))
  })
}

/**
 * Start a finished-but-incomplete fetch again with what it was given. The
 * CLI skips what is already there and huggingface_hub resumes partials.
 */
export async function resumeMediaFetch(ctx, jobId) {
  const previous = ctx.jobs.get(jobId)
  if (previous.type !== 'media-model-fetch') throw badRequest('Dieser Job ist kein Media-API-Download.')
  if (!previous.finished) throw conflict('Dieser Download läuft noch — er muss nicht fortgesetzt werden.')
  const { model, profile, task } = previous.meta ?? {}
  if (!model) throw badRequest('Zu diesem Job sind keine Download-Angaben gespeichert.')
  const job = await startMediaFetch(ctx, { model, profile, task: task || undefined })
  ctx.jobs.cancel(previous.id)
  return job
}
