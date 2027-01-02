import { z } from 'zod'

import { MEDIA_CONTAINER_MODELS_DIR, ROLE } from '../../../shared/constants.js'
import { AppError, badRequest, conflict, failedDependency, notFound } from '../lib/errors.js'
import { log } from '../lib/log.js'
import { redact } from '../lib/redact.js'
import { buildMediaRemoveArgv } from '../podman/argv.js'
import { createVerified, imageId, startVerifiedContainer } from '../podman/client.js'
import { listServers } from '../podman/servers.js'
import { assertMediaImageAllowed, pinMediaDir, verifyMediaMounts } from './config.js'
import { mediaFetchBusy, withMediaTreeForRemoval } from './fetch.js'
import { invalidateMediaInventory, mediaInventory } from './models.js'
import { mediaStatus } from './service.js'

/** A service job that still needs its model's files. */
const OPEN_JOB = ['queued', 'running']

/** The `remove --json` document, version 1. Validated: it comes out of a container. */
export const removalSchema = z.object({
  version: z.literal(1),
  dry_run: z.boolean(),
  model: z.string(),
  profile: z.string(),
  files: z.array(z.string()),
  partials: z.array(z.string()),
  kept: z.array(z.object({ path: z.string(), used_by: z.array(z.string()) })),
  skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
  bytes: z.number().int().nonnegative(),
})

/**
 * Read what `media-api-models remove --json` printed: one document on
 * success, an `error` event on a refusal, an argparse complaint from an image
 * that predates the subcommand.
 */
export function parseRemoval(code, stdout, stderr) {
  const lines = String(stdout ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
  let doc
  try {
    doc = lines.length ? JSON.parse(lines.at(-1)) : null
  } catch {
    doc = null
  }
  if (code !== 0) {
    if (/invalid choice: 'remove'/.test(String(stderr))) {
      return failedDependency(
        'This Media API image cannot delete models yet. Pull or build the image again.',
      )
    }
    const detail =
      doc?.event === 'error' && typeof doc.message === 'string'
        ? doc.message
        : `${stderr}`.trim().split('\n').filter(Boolean).slice(-3).join(' · ')
    return new AppError(
      502,
      'remove_failed',
      `media-api-models remove ended with status ${code}${detail ? `: ${redact(detail)}` : ''}`,
    )
  }
  const result = removalSchema.safeParse(doc)
  if (!result.success) {
    return new AppError(502, 'bad_removal', 'media-api-models remove returned an unknown shape.')
  }
  return result.data
}

/** The inventory entry for a removal request, or the reason there is none. */
async function resolveTarget(ctx, { model, profile }) {
  assertMediaImageAllowed(ctx, ctx.media.data.image)
  const inventory = await mediaInventory(ctx, { force: true })
  const entry = inventory.models.find((m) => m.id === model)
  if (!entry) {
    throw notFound(
      `No model “${model}”. Available: ${inventory.models.map((m) => m.id).join(', ') || 'none'}.`,
    )
  }
  const chosen = entry.profiles.find((p) => p.id === profile)
  if (!chosen) {
    throw notFound(
      `${entry.label} has no profile “${profile}”. Available: ${entry.profiles.map((p) => p.id).join(', ')}.`,
    )
  }
  if (chosen.status === 'unsupported') {
    throw badRequest(`${entry.label} · ${chosen.label} cannot be used; there is nothing to delete for it.`)
  }
  return { inventory, entry, chosen, label: `${entry.label} · ${chosen.label}` }
}

/**
 * Whether the media API service may lose these files now.
 *
 * Only a service on this same model tree matters. It mounts the tree
 * read-only and loads a profile when a job needs it, so files deleted under
 * an open job for this model would fail that job halfway; a profile that is
 * merely resident keeps working from memory until the service switches away
 * from it, and is reported, not refused. If the service cannot be asked —
 * starting, unhealthy, key rotated but not restarted, or a second media
 * container on the same tree — the removal is refused rather than guessed.
 *
 * @returns {Promise<{running: boolean, resident: boolean, container: string|null}>}
 */
async function serviceGate(ctx, modelsDir, target) {
  const { entry, chosen, label } = target
  const servers = (await listServers()).filter(
    (s) => s.role === ROLE.media && s.running && s.mediaModelsDir === modelsDir,
  )
  if (!servers.length) return { running: false, resident: false, container: null }
  const own = servers.find((s) => s.name === ctx.media.data.name)
  const foreign = servers.filter((s) => s !== own)
  if (foreign.length) {
    throw conflict(
      `The container ${foreign.map((s) => s.name).join(', ')} uses this models directory and cannot be asked whether it needs ${label} right now. Stop it first.`,
    )
  }
  const status = await mediaStatus(ctx)
  const service = status.service
  if (!service || service.error) {
    const why = service?.error ?? (status.drift?.secrets ? 'the API key was changed, the service not created again yet' : 'not reachable')
    throw conflict(
      `The Media API runs on this models directory but cannot be asked whether it uses ${label} right now (${why}). Stop it on the Servers page, then delete.`,
      { container: own.name },
    )
  }
  const open = (service.jobs ?? []).filter((j) => OPEN_JOB.includes(j.status) && j.model === entry.id)
  if (open.length) {
    throw conflict(
      `The Media API has ${open.length === 1 ? 'an open job' : `${open.length} open jobs`} with ${entry.label}. Delete only once ${open.length === 1 ? 'it has' : 'they have'} finished, or cancel ${open.length === 1 ? 'it' : 'them'}.`,
      { jobs: open.map((j) => j.id) },
    )
  }
  const resident = service.resident?.model === entry.id && service.resident?.profile === chosen.id
  return { running: true, resident, container: own.name }
}

async function runRemove(ctx, inventory, { model, profile, dryRun }) {
  assertMediaImageAllowed(ctx, inventory.image)
  if (!(await imageId(inventory.image))) {
    throw failedDependency(`The image ${inventory.image} is not present locally. Pull it first under “Images”.`)
  }
  const pin = {
    ...pinMediaDir('The models directory', inventory.modelsDir, 0o755),
    destination: MEDIA_CONTAINER_MODELS_DIR,
  }
  const argv = buildMediaRemoveArgv({ image: inventory.image, modelsDir: pin.path, model, profile, dryRun })
  const verify = (mounts) => verifyMediaMounts(mounts, [pin])
  const id = await createVerified(argv, verify)
  const { code, stdout, stderr } = await startVerifiedContainer(id, verify, { attach: true })
  const result = parseRemoval(code, stdout, stderr)
  if (result instanceof Error) throw result
  return result
}

function residentWarning(gate, label) {
  return gate.resident
    ? `${label} is loaded in the running service. It keeps working with it from memory until it switches models; after that the files are missing.`
    : null
}

/**
 * What removing a profile would delete, keep and skip — the image's own
 * `remove --dry-run`, on a read-only mount — plus whether it may run now.
 */
export async function planMediaRemoval(ctx, request) {
  const target = await resolveTarget(ctx, request)
  const plan = await runRemove(ctx, target.inventory, { ...request, dryRun: true })
  let blocked = null
  let gate = { running: false, resident: false, container: null }
  const busy = mediaFetchBusy(ctx)
  if (busy) blocked = `A Media API download is running${busy.title ? ` (${busy.title})` : ''} — deleting is possible only afterwards.`
  try {
    gate = await serviceGate(ctx, target.inventory.modelsDir, target)
  } catch (err) {
    if (!(err instanceof AppError)) throw err
    blocked ??= err.message
  }
  return {
    model: target.entry.id,
    profile: target.chosen.id,
    label: target.label,
    plan,
    service: { running: gate.running, resident: gate.resident, container: gate.container },
    blocked,
    warning: residentWarning(gate, target.label),
  }
}

/**
 * Delete a profile's files with the image's `media-api-models remove`.
 *
 * Refused while a fetch runs (and no fetch starts meanwhile), while the
 * service on this tree has an open job for the model or cannot be asked, and
 * when the profile has nothing of its own on disk. Which files go — and which
 * stay because another profile on disk uses them — is the image registry's
 * decision.
 */
export async function removeMediaModel(ctx, request) {
  return withMediaTreeForRemoval(ctx, async () => {
    const target = await resolveTarget(ctx, request)
    const { chosen, label } = target
    if (chosen.removable === false) {
      const shared = chosen.shared_with ?? []
      throw conflict(
        shared.length
          ? `Nothing to delete: everything of ${label} on disk is also used by ${shared.join(', ')}.`
          : `Nothing of ${label} is on disk.`,
        { sharedWith: shared },
      )
    }
    const gate = await serviceGate(ctx, target.inventory.modelsDir, target)
    try {
      const result = await runRemove(ctx, target.inventory, { ...request, dryRun: false })
      log.info(
        `Media API: ${label} deleted — ${result.files.length} file(s), ${result.partials.length} leftovers, ${result.bytes} bytes; ${result.kept.length} shared file(s) kept.`,
      )
      return {
        model: target.entry.id,
        profile: chosen.id,
        label,
        result,
        warning: residentWarning(gate, label),
      }
    } finally {
      invalidateMediaInventory()
    }
  })
}
