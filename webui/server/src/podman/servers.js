import fs from 'node:fs'
import net from 'node:net'
import { randomBytes } from 'node:crypto'

import {
  CONTAINER_PORT,
  ENGINE,
  IMAGE_REPO,
  MEDIA_CONTAINER_DATA_DIR,
  MEDIA_CONTAINER_MODELS_DIR,
  LOOM_SECRET_MOUNT,
  MEDIA_PORT,
  NAME_RE,
  PORT_MAX,
  PORT_MIN,
  ROLE,
  RPC_PORT,
  SERVER_DEFAULTS,
} from '../../../shared/constants.js'
import { checkMediaApiKey } from '../../../shared/media.js'
import { normalizeRpcPeers, parseRpcPeer } from '../../../shared/rpc.js'
import { badRequest, conflict, failedDependency, notFound } from '../lib/errors.js'
import { log } from '../lib/log.js'
import { registerSecret } from '../lib/redact.js'
import { mtpLayers } from '../models/gguf.js'
import { safeResolve } from '../models/paths.js'
import { kindOfRef } from '../images/catalog.js'
import { checkLoomPackage, loomKeyPath, removeLoomKey, writeLoomKey } from '../loom/packages.js'
import {
  assertMediaImageAllowed,
  checkMediaConfig,
  mediaModelsDir,
  mediaSpec,
  pinMediaDir,
  verifyMediaMounts,
} from '../media/config.js'
import {
  buildLoomRunArgv,
  buildMediaRunArgv,
  buildRpcRunArgv,
  buildRunArgv,
  hostModelPath,
  normalizeModelPath,
  rpcCacheVolume,
} from './argv.js'
import { buildLabels, buildLoomLabels, buildMediaLabels, buildRpcLabels, parseLabels } from './labels.js'
import {
  containerExists,
  createVerified,
  imageId,
  inspectContainer,
  invalidatePsCache,
  listAll,
  listManaged,
  removeContainer,
  runContainer,
  startVerifiedContainer,
  stopContainer,
} from './client.js'
import { verifyGpuDevices } from './devices.js'
import { resolveExtraArgs } from './features.js'
import { closeLogSession } from './logstream.js'

/** States in which a container actually holds its published ports. */
const HOLDS_PORTS = new Set(['running', 'paused'])
/** Process-local reservation closes the two-simultaneous-start race. */
const mediaStarts = new WeakSet()

/**
 * The container currently occupying `port`, or null.
 *
 * Only running (or paused) containers count. A stopped container still lists
 * its port mapping in `podman ps -a`, but the port is free — blocking on that
 * refused starts for a container the user had already shut down.
 *
 * @param {any[]} containers entries from `podman ps -a --format json`
 * @param {number} port host port
 * @param {string} [ignoreName] container we are about to replace
 */
export function findPortConflict(containers, port, ignoreName) {
  for (const entry of containers ?? []) {
    const name = (entry.Names ?? [])[0]
    if (name === ignoreName) continue
    if (!HOLDS_PORTS.has(String(entry.State ?? '').toLowerCase())) continue

    const taken = (entry.Ports ?? []).some(
      (p) => Number(p.host_port) === Number(port) && (p.protocol ?? 'tcp') === 'tcp',
    )
    if (taken) return name ?? entry.Id?.slice(0, 12) ?? 'unknown'
  }
  return null
}

/** Whether `ignoreName` is the one holding the port (so freeing it is imminent). */
function replacedContainerHoldsPort(containers, port, ignoreName) {
  if (!ignoreName) return false
  const entry = (containers ?? []).find((c) => (c.Names ?? [])[0] === ignoreName)
  if (!entry || !HOLDS_PORTS.has(String(entry.State ?? '').toLowerCase())) return false
  return (entry.Ports ?? []).some((p) => Number(p.host_port) === Number(port))
}

/** Shape a `podman ps` entry into what the UI needs. */
export function describeContainer(entry) {
  const labels = parseLabels(entry.Labels ?? {})
  const name = (entry.Names ?? [])[0] ?? entry.Id?.slice(0, 12) ?? 'unknown'
  // Each role publishes a different container port — 50052 for a worker, 8000
  // for the media API, 11434 for llama-server. Looking for the wrong one would
  // silently report "no port" for that whole role.
  const innerPort =
    labels.role === ROLE.rpc ? RPC_PORT : labels.role === ROLE.media ? MEDIA_PORT : CONTAINER_PORT
  const published = (entry.Ports ?? []).find((p) => p.container_port === innerPort)
  return {
    name,
    id: entry.Id,
    image: entry.Image ?? labels.image,
    state: entry.State ?? 'unknown',
    status: entry.Status ?? '',
    createdAt: entry.CreatedAt ?? labels.createdAt,
    hostPort: published?.host_port ?? labels.hostPort,
    running: entry.State === 'running',
    ...labels,
  }
}

export async function listServers() {
  const entries = await listManaged({ force: true })
  return entries.map(describeContainer).sort((a, b) => a.name.localeCompare(b.name))
}

export async function getServer(name) {
  const servers = await listServers()
  const server = servers.find((s) => s.name === name)
  if (!server) throw notFound(`No managed server named “${name}”.`)
  return server
}

export async function getServerDetail(name) {
  const server = await getServer(name)
  const inspect = await inspectContainer(name)
  return {
    ...server,
    // The resolved argv is shown in the UI so the user can compare it against a
    // manual run-llama-server.sh invocation.
    command: inspect?.Config?.Cmd ?? null,
    restartPolicy: inspect?.HostConfig?.RestartPolicy?.Name ?? null,
    exitCode: inspect?.State?.ExitCode ?? null,
  }
}

/**
 * Recover the API key from a container's resolved command.
 *
 * The key is deliberately not stored in a label — labels are readable by every
 * process of this user — so the container's argv is the only place left that
 * still knows it. It is no more exposed there than it already is: the server
 * detail page shows that same argv.
 *
 * @param {string[]|null} command `Config.Cmd` from `podman inspect`
 * @returns {string} the key, or '' when the container predates it or was
 *   started by hand without one
 */
export function apiKeyFromCommand(command) {
  const argv = Array.isArray(command) ? command : []
  const at = argv.indexOf('--api-key')
  if (at === -1) return ''
  const value = argv[at + 1]
  return typeof value === 'string' ? value : ''
}

/**
 * Turn a running container back into a profile the user can save.
 *
 * Everything a profile needs is already on the container as a label, except the
 * key — see apiKeyFromCommand. A Loom server's key is not in its command at all
 * but in its key file; the caller fills that in (see readLoomKey). Fields a container predating a given label does
 * not carry come back as the same defaults a fresh profile would have, so the
 * dialog opens on something sane rather than on nulls.
 *
 * @param {object} server a describeContainer() result, plus `command`
 * @returns {object} a body the profiles endpoint accepts
 */
export function profileFromContainer(server) {
  return {
    name: server.name,
    image: server.image ?? IMAGE_REPO,
    modelPath: server.modelPath ?? '',
    mmprojPath: server.mmprojPath ?? '',
    specType: server.specType ?? '',
    specDraftModel: server.specDraftModel ?? '',
    specDraftNMax: server.specDraftNMax ?? null,
    port: server.hostPort ?? CONTAINER_PORT,
    ctxSize: server.ctxSize ?? SERVER_DEFAULTS.ctxSize,
    gpuLayers: server.gpuLayers ?? SERVER_DEFAULTS.gpuLayers,
    threads: server.threads ?? SERVER_DEFAULTS.threads,
    apiKey: apiKeyFromCommand(server.command),
    extraArgs: server.extraArgs ?? '',
    rpcPeers: server.rpcPeers ?? [],
    engine: server.engine ?? ENGINE.llama,
    loomPreset: server.loomPreset ?? '',
    // Never inherited: a container running now says nothing about whether the
    // user wants it back after a reboot.
    autostart: false,
  }
}

/**
 * The start spec a saved profile stands for. One place for it, since three
 * start a profile (the servers route, the profile's launch, autostart) and a
 * field missing from one of them would silently start something else.
 */
export function specFromProfile(profile) {
  return {
    name: profile.name,
    engine: profile.engine ?? ENGINE.llama,
    image: profile.image,
    modelPath: profile.modelPath,
    mmprojPath: profile.mmprojPath,
    specType: profile.specType,
    specDraftModel: profile.specDraftModel,
    specDraftNMax: profile.specDraftNMax,
    port: profile.port,
    ctxSize: profile.ctxSize,
    gpuLayers: profile.gpuLayers,
    threads: profile.threads,
    apiKey: profile.apiKey,
    extraArgs: profile.extraArgs,
    rpcPeers: profile.rpcPeers,
    loomPreset: profile.loomPreset ?? '',
    profileId: profile.id,
  }
}

export function generateApiKey() {
  return randomBytes(16).toString('hex')
}

/**
 * Try to bind the port ourselves to see whether it is free.
 *
 * Cheaper and more truthful than parsing `ss`: it answers exactly the question
 * podman is about to ask. Anything other than a clear "in use" is treated as
 * free — a probe that fails for its own reasons must not block a start.
 *
 * @returns {Promise<string|null>} a short reason when occupied, else null
 */
export function portInUse(port) {
  return new Promise((resolve) => {
    const server = net.createServer()
    const done = (result) => {
      server.removeAllListeners()
      try {
        server.close()
      } catch {
        /* already closed */
      }
      resolve(result)
    }
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') done('EADDRINUSE')
      else if (err.code === 'EACCES') done('permission denied')
      else done(null)
    })
    server.once('listening', () => done(null))
    try {
      server.listen({ port, host: '0.0.0.0', exclusive: true })
    } catch {
      done(null)
    }
  })
}

/**
 * Checks every container start shares: a usable name, a free port, an image we
 * are willing to run.
 *
 * The port checks exist because the script learned them the hard way — a taken
 * port produces a container that dies on bind, and with
 * `--restart unless-stopped` that becomes a silent loop.
 */
async function validateCommon(ctx, spec, { ignoreName } = {}) {
  const settings = ctx.settings

  if (!NAME_RE.test(spec.name ?? '')) {
    throw badRequest(
      'Invalid container name. Allowed are letters, digits, dot, underscore and hyphen (at most 63 characters).',
    )
  }

  const port = Number(spec.port)
  if (!Number.isInteger(port) || port < PORT_MIN || port > PORT_MAX) {
    throw badRequest(`The port must be between ${PORT_MIN} and ${PORT_MAX}.`)
  }

  if (!settings.allowCustomImages && !spec.image.startsWith(`${IMAGE_REPO}:`)) {
    throw badRequest(
      `Only images from ${IMAGE_REPO} are allowed. Arbitrary images can be enabled in the settings.`,
    )
  }

  const all = await listAll()
  const blocker = findPortConflict(all, port, ignoreName)
  if (blocker) {
    throw conflict(`Port ${port} is already in use by the running container “${blocker}”. Choose another host port.`)
  }

  // Containers are not the only thing that can hold a port. Probing catches a
  // native process too — but not when the port belongs to the very container
  // we are about to stop and replace.
  if (!replacedContainerHoldsPort(all, port, ignoreName)) {
    const occupant = await portInUse(port)
    if (occupant) {
      throw conflict(
        `Port ${port} is already in use (${occupant}), but not by a container. Stop that process or choose another host port.`,
      )
    }
  }

  return { port }
}

/**
 * Validate a llama-server start request before anything is spawned.
 *
 * On top of the common checks: a missing model file plus
 * `--restart unless-stopped` produces a silent crash loop, so the file has to
 * exist before we hand the spec to podman.
 */
export async function validateSpec(ctx, spec, { ignoreName } = {}) {
  const settings = ctx.settings
  const { port } = await validateCommon(ctx, spec, { ignoreName })

  // Path traversal guard — the same one every filesystem entry point uses.
  const rel = normalizeModelPath(spec.modelPath)
  safeResolve(settings.modelsDir, rel)

  const hostPath = hostModelPath(settings.modelsDir, rel)
  if (!fs.existsSync(hostPath)) {
    throw failedDependency(
      `Model file not found: ${hostPath}. Without it the container would end up in a silent restart loop.`,
    )
  }

  // A vision model's projector gets the same treatment. Checking it here rather
  // than letting llama-server fail matters more than for the model itself: a
  // missing projector does not stop the server, it just makes every image
  // request fail later with nothing pointing at the cause.
  let mmprojRel = ''
  if (spec.mmprojPath) {
    mmprojRel = normalizeModelPath(spec.mmprojPath)
    safeResolve(settings.modelsDir, mmprojRel)
    const mmprojHostPath = hostModelPath(settings.modelsDir, mmprojRel)
    if (!fs.existsSync(mmprojHostPath)) {
      throw failedDependency(`Vision projector not found: ${mmprojHostPath}.`)
    }
  }

  // Speculative decoding drafts from a second model. Without one llama-server
  // starts, accepts the flag and drafts nothing — no error, no speed-up. So a
  // draft model is required, with one exception: draft-mtp on a model that
  // carries its own MTP head (Qwen4), which llama.cpp loads from the model
  // file itself. That is checked against the GGUF, not assumed, so a model
  // without a head (Qwen3.8-Flash-Next keeps its heads in separate files)
  // is still refused instead of running without the speed-up.
  let specDraftRel = ''
  if (spec.specType === 'draft-mtp' && !spec.specDraftModel) {
    let layers
    try {
      layers = await mtpLayers(hostPath)
    } catch (err) {
      throw badRequest(
        `MTP without a draft model: the metadata of ${rel} cannot be read (${err.message}). ` +
          'Choose a draft model.',
      )
    }
    if (layers < 1) {
      throw badRequest(
        `${rel} has no built-in MTP head. For “draft-mtp”, choose the MTP head as ` +
          'draft model (for Qwen3.8-Flash-Next in the subfolder MTP/).',
      )
    }
  } else if (spec.specType) {
    if (!spec.specDraftModel) {
      throw badRequest(
        `“${spec.specType}” needs a draft model. Without one the server would run without ` +
          'any speed-up and without an error message.',
      )
    }
    specDraftRel = normalizeModelPath(spec.specDraftModel)
    safeResolve(settings.modelsDir, specDraftRel)
    const draftHostPath = hostModelPath(settings.modelsDir, specDraftRel)
    if (!fs.existsSync(draftHostPath)) {
      throw failedDependency(`Draft model not found: ${draftHostPath}.`)
    }
  }

  return { rel, mmprojRel, specDraftRel, hostPath, port }
}

/**
 * Can we open a TCP connection to this address?
 *
 * The only health signal an RPC worker gives from the outside — it speaks a
 * binary protocol, not HTTP, so there is no endpoint to ask.
 */
export function tcpReachable(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const socket = new net.Socket()
    const done = (result) => {
      socket.removeAllListeners()
      socket.destroy()
      resolve(result)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done({ reachable: true }))
    socket.once('timeout', () => done({ reachable: false, reason: 'Timed out' }))
    socket.once('error', (err) => done({ reachable: false, reason: err.code || err.message }))
    socket.connect(port, host)
  })
}

/** Probe every peer concurrently; the slowest one decides how long this takes. */
export async function probeRpcPeers(peers, timeoutMs = 2000) {
  return Promise.all(
    peers.map(async (peer) => {
      const parsed = parseRpcPeer(peer)
      if (!parsed) return { peer, reachable: false, reason: 'Invalid address' }
      const result = await tcpReachable(parsed.host, parsed.port, timeoutMs)
      return { peer, ...result }
    }),
  )
}

/**
 * The image has to fit the engine: a Loom image runs no llama-server and a
 * llama-server image no Loom, and either mix-up would only show as a container
 * that dies on start. Images outside the catalog (custom, allowed by the
 * setting) are the user's call.
 */
function checkImageEngine(image, engine) {
  const kind = kindOfRef(image)
  if (!kind) return
  if (engine === ENGINE.loom && kind !== 'loom') {
    throw badRequest(`${image} is not a Loom image. For Loom, choose the image ${IMAGE_REPO}:loom.`)
  }
  if (engine !== ENGINE.loom && kind !== 'llama') {
    throw badRequest(
      kind === 'loom'
        ? `${image} is the Loom image. For a Loom server, choose the engine “Loom”.`
        : `${image} is not a llama-server image.`,
    )
  }
}

/**
 * Create and start a container.
 *
 * @param {object} ctx
 * @param {object} spec name, image, modelPath, port, ctxSize, gpuLayers, threads, apiKey, extraArgs, profileId
 * @param {{replace?: boolean, onLog?: (line: string) => void}} [opts]
 */
export async function createServer(ctx, spec, { replace = false, onLog = () => {} } = {}) {
  if (spec.engine === ENGINE.loom) return createLoomServer(ctx, spec, { replace, onLog })
  checkImageEngine(spec.image, ENGINE.llama)
  const settings = ctx.settings
  const exists = await containerExists(spec.name)
  if (exists && !replace) {
    throw conflict(
      `A container named “${spec.name}” already exists.`,
      { existing: spec.name },
    )
  }

  const { rel, mmprojRel, specDraftRel } = await validateSpec(ctx, spec, {
    ignoreName: exists ? spec.name : undefined,
  })

  // A cluster run reaches out to other machines. Check them before we start,
  // because llama-server exits when a peer refuses — and `--restart
  // unless-stopped` would turn that into the silent loop we guard against
  // everywhere else.
  const { peers: rpcPeers, invalid } = normalizeRpcPeers(spec.rpcPeers ?? [])
  if (invalid.length) {
    throw badRequest(`Invalid RPC address: ${invalid.join(', ')}. Expected host:port.`)
  }
  if (rpcPeers.length) {
    onLog(`Checking ${rpcPeers.length} RPC nodes…`)
    const probes = await probeRpcPeers(rpcPeers)
    const dead = probes.filter((p) => !p.reachable)
    if (dead.length) {
      throw failedDependency(
        `RPC node not reachable: ${dead.map((d) => `${d.peer} (${d.reason})`).join(', ')}. ` +
          'Start the RPC worker there before bringing up the cluster.',
        { peers: probes },
      )
    }
    onLog(`All ${rpcPeers.length} RPC nodes reachable.`)
  }

  if (exists) {
    onLog(`Ersetze vorhandenen Container '${spec.name}' …`)
    closeLogSession(spec.name)
    await stopContainer(spec.name)
    await removeContainer(spec.name, { force: true })
  }

  // Empty extraArgs means "work it out from the image", exactly as the script's
  // empty EXTRA_ARGS does. An explicit value skips detection entirely.
  let extraArgs = (spec.extraArgs ?? '').trim()
  if (!extraArgs) {
    const detected = await resolveExtraArgs(ctx, spec.image, { onLog })
    extraArgs = detected.extraArgs
  } else {
    onLog(`Using the given extra arguments: ${extraArgs}`)
  }

  const apiKey = spec.apiKey || generateApiKey()
  registerSecret(apiKey)

  const labels = buildLabels({
    role: ROLE.server,
    profileId: spec.profileId,
    modelPath: rel,
    mmprojPath: mmprojRel,
    specType: spec.specType,
    specDraftModel: specDraftRel,
    specDraftNMax: spec.specDraftNMax,
    image: spec.image,
    ctxSize: spec.ctxSize,
    gpuLayers: spec.gpuLayers,
    threads: spec.threads,
    hostPort: spec.port,
    extraArgs,
    rpcPeers,
  })

  const argv = buildRunArgv({
    containerName: spec.name,
    image: spec.image,
    hostPort: spec.port,
    modelsDir: settings.modelsDir,
    modelPath: rel,
    mmprojPath: mmprojRel,
    specType: spec.specType,
    specDraftModel: specDraftRel,
    specDraftNMax: spec.specDraftNMax,
    ctxSize: spec.ctxSize,
    gpuLayers: spec.gpuLayers,
    threads: spec.threads,
    apiKey,
    extraArgs,
    rpcPeers,
    labels,
  })

  onLog(`Starting ${spec.name} (${spec.image}) on port ${spec.port}…`)
  const id = await runContainer(argv)
  log.info(`Server “${spec.name}” started (${id.slice(0, 12)}).`)

  return {
    name: spec.name,
    id,
    apiKey,
    extraArgs,
    mmprojPath: mmprojRel,
    specType: spec.specType ?? '',
    specDraftModel: specDraftRel,
    rpcPeers,
  }
}

/**
 * Create and start a Loom server.
 *
 * The same lifecycle as a llama-server — a `server` with a name, a port, a key
 * and a profile — but a different container: the image publishes Loom behind
 * its own auth proxy, the model is a Loom package, and the key is a file. No
 * feature detection: the Loom image takes no llama-server flags.
 *
 * The package is checked before anything is replaced, so a bad start leaves a
 * running server as it was. The key file is written last before podman runs,
 * and only removed again when the container that would have used it was never
 * created.
 *
 * @param {object} ctx
 * @param {object} spec name, image, modelPath (package directory), port, apiKey, loomPreset, extraArgs, profileId
 * @param {{replace?: boolean, onLog?: (line: string) => void}} [opts]
 */
export async function createLoomServer(ctx, spec, { replace = false, onLog = () => {} } = {}) {
  const settings = ctx.settings
  checkImageEngine(spec.image, ENGINE.loom)
  const exists = await containerExists(spec.name)
  if (exists && !replace) {
    throw conflict(`A container named “${spec.name}” already exists.`, { existing: spec.name })
  }
  await validateCommon(ctx, spec, { ignoreName: exists ? spec.name : undefined })
  const pkg = checkLoomPackage(settings.modelsDir, spec.modelPath, spec.loomPreset ?? '')

  // `podman run` would pull a missing image inside the request; the images
  // page does that with progress.
  if (!(await imageId(spec.image))) {
    throw failedDependency(`The image ${spec.image} is not present locally. Pull it first under “Images”.`)
  }

  if (exists) {
    onLog(`Ersetze vorhandenen Container '${spec.name}' …`)
    closeLogSession(spec.name)
    await stopContainer(spec.name)
    await removeContainer(spec.name, { force: true })
  }

  const apiKey = spec.apiKey || generateApiKey()
  registerSecret(apiKey)
  const extraArgs = (spec.extraArgs ?? '').trim()
  const keyFile = writeLoomKey(spec.name, apiKey)

  const labels = buildLoomLabels({
    profileId: spec.profileId,
    modelPath: pkg.rel,
    image: spec.image,
    hostPort: spec.port,
    loomPreset: pkg.preset,
    extraArgs,
  })
  const argv = buildLoomRunArgv({
    containerName: spec.name,
    image: spec.image,
    hostPort: spec.port,
    modelsDir: settings.modelsDir,
    modelPath: pkg.rel,
    keyFile,
    loomPreset: pkg.preset,
    extraArgs,
    labels,
  })

  onLog(`Starting Loom server ${spec.name} (${pkg.id}) on port ${spec.port}…`)
  let id
  try {
    id = await runContainer(argv)
  } catch (err) {
    if (!(await containerExists(spec.name))) removeLoomKey(spec.name)
    throw err
  }
  log.info(`Loom server “${spec.name}” started (${id.slice(0, 12)}).`)

  return {
    name: spec.name,
    id,
    engine: ENGINE.loom,
    apiKey,
    modelName: spec.name,
    loomPreset: pkg.preset,
    extraArgs,
  }
}

/**
 * Create and start a ggml-rpc-server worker, offering this machine's GPU to a
 * llama-server running elsewhere.
 *
 * @param {object} ctx
 * @param {object} spec name, image, port, bindAddress
 * @param {{replace?: boolean, onLog?: (line: string) => void}} [opts]
 */
export async function createRpcWorker(ctx, spec, { replace = false, onLog = () => {} } = {}) {
  const exists = await containerExists(spec.name)
  if (exists && !replace) {
    throw conflict(`A container named “${spec.name}” already exists.`, {
      existing: spec.name,
    })
  }

  await validateCommon(ctx, spec, { ignoreName: exists ? spec.name : undefined })

  if (exists) {
    onLog(`Ersetze vorhandenen Container '${spec.name}' …`)
    closeLogSession(spec.name)
    await stopContainer(spec.name)
    await removeContainer(spec.name, { force: true })
  }

  const labels = buildRpcLabels({ image: spec.image, hostPort: spec.port })
  const argv = buildRpcRunArgv({
    containerName: spec.name,
    image: spec.image,
    hostPort: spec.port,
    bindAddress: spec.bindAddress ?? '',
    cacheVolume: rpcCacheVolume(spec.name),
    labels,
  })

  onLog(`Starting RPC worker ${spec.name} (${spec.image}) on port ${spec.port}…`)
  const id = await runContainer(argv)
  log.info(`RPC worker “${spec.name}” started (${id.slice(0, 12)}).`)

  return { name: spec.name, id, role: ROLE.rpc, port: spec.port }
}

/**
 * Create and start the media API.
 *
 * Unlike the other two this takes no spec of its own: the service is one per
 * box, and its container is made from its settings — the stored ones (apply,
 * autostart), or the stored ones with the Servers page's few choices applied,
 * which the caller stores once this succeeded. Before podman sees anything,
 * every way the container could fail closed on start is ruled out — secrets
 * that exist and that the service would accept, directories that exist, an
 * image that is present — because the service exits 2 on a bad configuration
 * and `--restart unless-stopped` would turn that into a loop.
 *
 * A key of the user's own (`apiKey`) is written in the same step as the
 * generated secrets, inside their checkpoint: a start that fails leaves the
 * previous key in place, so a refused start never changes what clients use.
 *
 * @param {object} ctx
 * @param {{config?: object, replace?: boolean, apiKey?: string|null, persist?: (() => Promise<unknown>)|null, onLog?: (line: string) => void}} [opts]
 */
export async function createMediaServer(
  ctx,
  { config = ctx.media.data, replace = false, apiKey = null, persist = null, onLog = () => {} } = {},
) {
  if (apiKey) {
    // Masked in any log line from here on, even if the start fails early.
    registerSecret(apiKey)
    const problem = checkMediaApiKey(apiKey)
    if (problem) throw badRequest(`This key would be invalid for the Media API: ${problem}`)
  }
  if (mediaStarts.has(ctx)) throw conflict('The Media API is already being created. Wait until that start has finished.')
  mediaStarts.add(ctx)
  let candidate = null
  let secrets = null
  try {
    assertMediaImageAllowed(ctx, config.image)
    checkMediaConfig(ctx, config)

    const managedMedia = (await listServers()).find((server) => server.role === ROLE.media)
    if (managedMedia) {
      throw conflict(
        `The Media API “${managedMedia.name}” already exists on this box. Remove it explicitly before creating a new one.`,
        { existing: managedMedia.name, removalRequired: true },
      )
    }
    if (replace) {
      throw conflict('The Media API is not replaced while running. Remove the existing container first.')
    }
    const exists = await containerExists(config.name)
    if (exists) {
      throw conflict(`A container named “${config.name}” already exists.`, { existing: config.name })
    }
    await validateCommon(ctx, { name: config.name, port: config.port, image: config.image })

  // `podman run` would pull a missing image itself — tens of gigabytes inside
  // a request with a two-minute timeout. The images page does that properly.
  if (!(await imageId(config.image))) {
    throw failedDependency(`The image ${config.image} is not present locally. Pull it first under “Images”.`)
  }

  secrets = ctx.mediaSecrets.checkpoint()
  if (apiKey) ctx.mediaSecrets.setApiKey(apiKey)
  ctx.mediaSecrets.ensure()
  // Only a service allowed to download gets the Hugging Face token, and then as
  // a read-only file, like the key.
  ctx.mediaSecrets.syncHfToken(config.allowDownloads ? ctx.config.data.hfToken || null : null)

  // The mount sources once more, as close to podman as it gets: created if
  // missing, links and protected trees refused, and exactly the paths the
  // spec mounts — a directory swapped for a link since the first check fails
  // here instead of being mounted.
  const pins = [
    { ...pinMediaDir('The models directory', mediaModelsDir(ctx, config), 0o755), destination: MEDIA_CONTAINER_MODELS_DIR },
    { ...pinMediaDir('The data directory', config.dataDir, 0o700), destination: MEDIA_CONTAINER_DATA_DIR },
  ]
  const [modelsDir, dataDir] = pins.map((p) => p.path)
  const spec = mediaSpec(ctx, config)
  if (spec.modelsDir !== modelsDir || spec.dataDir !== dataDir) {
    throw conflict('A directory changed while the container was being created. Try again.')
  }

  const labels = buildMediaLabels(spec)
  const argv = buildMediaRunArgv({ ...spec, labels })
  onLog(`Starting Media API ${config.name} (${config.image}) on ${config.bindAddress}:${config.port}…`)
  const verify = (mounts) => verifyMediaMounts(mounts, pins)
  candidate = await createVerified(argv, verify)
  await startVerifiedContainer(candidate, verify)
  const running = await inspectContainer(candidate)
  if (!running?.State?.Running) {
    throw failedDependency('The Media API was created but is not running after the start.')
  }
  if (persist) await persist()
  secrets.commit()
  log.info(`Media API “${config.name}” started (${candidate.slice(0, 12)}).`)

  return {
    name: config.name,
    id: candidate,
    role: ROLE.media,
    port: config.port,
    bindAddress: config.bindAddress,
    modelsDir,
    dataDir,
  }
  } catch (err) {
    if (candidate) await removeContainer(candidate, { force: true })
    secrets?.rollback()
    throw err
  } finally {
    mediaStarts.delete(ctx)
  }
}

/**
 * Where to reach a published port from this host. Loopback unless the port is
 * published on one specific address — then only that address answers. Both
 * come from our own labels, never from a request.
 */
export function probeHost(bindAddress) {
  return !bindAddress || bindAddress === '0.0.0.0' ? '127.0.0.1' : bindAddress
}

/**
 * Every managed role verifies saved GPU mappings before lifecycle execution.
 * Media additionally requires an image still allowed and bind sources that are
 * still exactly the directories that were checked.
 */
async function guardStart(ctx, server) {
  const info = await inspectContainer(server.name)
  const gpuOptions = { required: server.role !== ROLE.media || server.mediaBackend !== 'mock' }
  verifyGpuDevices(info, gpuOptions)
  const verifyGpu = (_mounts, current) => verifyGpuDevices(current, gpuOptions)
  // The Loom image exits 2 without its key, and the restart policy would loop
  // on that. The key file has to be where the container mounts it from.
  if (server.engine === ENGINE.loom) {
    const mount = (info?.Mounts ?? []).find((m) => m.Destination === LOOM_SECRET_MOUNT)
    if (!mount?.Source || !fs.existsSync(mount.Source)) {
      throw failedDependency(
        `The API key of “${server.name}” is missing (${mount?.Source ?? loomKeyPath(server.name)}). Create the server again to get a new one.`,
      )
    }
  }
  if (server.role !== ROLE.media) return verifyGpu
  // Check the image recorded on the container, not merely today's saved
  // settings. A custom image may have been created while custom images were
  // enabled and stopped after the policy was tightened.
  assertMediaImageAllowed(ctx, server.image)
  const wanted = [
    ['The models directory', MEDIA_CONTAINER_MODELS_DIR, 0o755],
    ['The data directory', MEDIA_CONTAINER_DATA_DIR, 0o700],
  ]
  const pins = wanted.map(([label, destination, mode]) => {
    const mount = (info?.Mounts ?? []).find((m) => m.Destination === destination)
    if (!mount?.Source) throw conflict(`${label}: the container has no mount for ${destination}.`)
    return { ...pinMediaDir(label, mount.Source, mode), destination }
  })
  return (mounts, current) => {
    verifyGpu(mounts, current)
    verifyMediaMounts(mounts, pins)
  }
}

export async function startServer(ctx, name) {
  const verify = await guardStart(ctx, await getServer(name))
  await startVerifiedContainer(name, verify)
  return getServer(name)
}

export async function stopServer(name) {
  await getServer(name)
  await stopContainer(name)
  return getServer(name)
}

export async function restartServer(ctx, name) {
  // Asked before stopping: a refused start must not leave the service down.
  await guardStart(ctx, await getServer(name))
  await stopServer(name)
  return startServer(ctx, name)
}

export async function deleteServer(name) {
  const server = await getServer(name)
  closeLogSession(name)
  await stopContainer(name)
  await removeContainer(name, { force: true })
  // Its key goes with it: a later server of the same name gets its own.
  if (server.engine === ENGINE.loom) removeLoomKey(name)
  invalidatePsCache()
  return { removed: name }
}

/**
 * Ask a running llama-server whether it is ready.
 *
 * The target is always 127.0.0.1 on a port taken from our own labels — never
 * from user input — so this cannot be turned into a general-purpose proxy.
 */
export async function serverHealth(name) {
  const server = await getServer(name)
  if (!server.running) return { reachable: false, state: server.state }
  if (!server.hostPort) return { reachable: false, reason: 'No published port.' }

  // An RPC worker speaks a binary protocol — there is no /health to ask. That
  // the port accepts a connection is the whole signal available.
  if (server.role === ROLE.rpc) {
    const result = await tcpReachable('127.0.0.1', server.hostPort)
    return { ...result, role: ROLE.rpc }
  }

  // The media API has an unauthenticated liveness route that says nothing but
  // "ok" — exactly the question asked here. Everything richer needs the key and
  // comes from GET /media.
  if (server.role === ROLE.media) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 3000)
    try {
      const res = await fetch(`http://${probeHost(server.bindAddress)}:${server.hostPort}/healthz`, {
        signal: controller.signal,
      })
      return { reachable: res.ok, status: res.status, role: ROLE.media }
    } catch (err) {
      return { reachable: false, reason: err.name === 'AbortError' ? 'Timed out' : err.message, role: ROLE.media }
    } finally {
      clearTimeout(timer)
    }
  }

  // For a cluster head, report each peer alongside its own health: the head
  // being up says nothing about whether it still has all its GPUs.
  const peers = server.rpcPeers?.length ? await probeRpcPeers(server.rpcPeers) : []

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 3000)
  try {
    const res = await fetch(`http://127.0.0.1:${server.hostPort}/health`, {
      signal: controller.signal,
    })
    const body = await res.text()
    let parsed = null
    try {
      parsed = JSON.parse(body)
    } catch {
      parsed = { raw: body.slice(0, 200) }
    }
    return { reachable: true, status: res.status, body: parsed, peers }
  } catch (err) {
    // The Loom image opens its port only once the model is ready, so a
    // refused connection from a running container means "still loading" —
    // what a llama-server says with a 503.
    if (server.engine === ENGINE.loom && err.cause?.code === 'ECONNREFUSED') {
      return { reachable: false, loading: true, reason: 'Model is loading', peers }
    }
    return {
      reachable: false,
      reason: err.name === 'AbortError' ? 'Timed out' : err.message,
      peers,
    }
  } finally {
    clearTimeout(timer)
  }
}
