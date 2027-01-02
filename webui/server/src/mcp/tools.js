import {
  ENGINE,
  IMAGE_REPO,
  JOB_FINISHED_STATUS,
  MEDIA_PORT,
  JOB_STATUS,
  JOB_TYPE,
  PORT_MAX,
  PORT_MIN,
  RPC_PORT,
  SPEC_TYPES,
  STANDARD_SERVICE_PORTS,
} from '../../../shared/constants.js'
import {
  MEDIA_BACKENDS,
  MEDIA_LIMITS,
  MEDIA_LOG_LEVELS,
  MEDIA_MEMORY_CHECKS,
} from '../../../shared/media.js'
import { ToolError } from './protocol.js'

/**
 * Every tool the MCP endpoint offers.
 *
 * Each one is a call to the REST API the browser uses, made with the caller's
 * own token — so validation, the "model still in use" refusals and the
 * firewall's hands-off rules apply to an agent exactly as they apply to a
 * click. A tool here adds convenience (defaults from the settings, a profile
 * found by name, waiting for a job), never a second path around the API.
 *
 * `api(method, path, {query, body})` resolves to the parsed JSON body or
 * throws a ToolError carrying the API's message.
 */

/* ------------------------------ schema helpers ------------------------------ */

const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra })
const bool = (description) => ({ type: 'boolean', description })
const obj = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const port = (description, extra = {}) => int(description, { minimum: PORT_MIN, maximum: PORT_MAX, ...extra })
const name = str('Container name, e.g. "qwen3" or "media-api".')
const replace = bool('Replace an existing container of the same name. Default: false.')
const image = (description) => str(description)

const READ = { readOnlyHint: true, openWorldHint: false }
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
/** Reaches Hugging Face or a registry — outside this box. */
const ONLINE_READ = { readOnlyHint: true, openWorldHint: true }
const ONLINE_WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: true }

const enc = encodeURIComponent

/** The llama-server fields shared by starting a server and saving a profile. */
const llamaSpec = {
  image: image('Image reference. If omitted: the default image from the settings. list_images shows what is available.'),
  modelPath: str(
    'GGUF relative to the models directory: the "primary" field of a group from list_models (for multi-part models the first part).',
  ),
  port: port('Host port on which llama-server becomes reachable (always 11434 inside the container).'),
  ctxSize: int('Context size in tokens. If omitted: the default from the settings. estimate_vram helps to choose.', {
    minimum: 256,
    maximum: 4_000_000,
  }),
  gpuLayers: int('GPU layers (-ngl). If omitted: the default from the settings, usually 999 = all.', {
    minimum: 0,
    maximum: 9999,
  }),
  threads: int('CPU threads. If omitted: the default from the settings.', { minimum: 1, maximum: 512 }),
  mmprojPath: str('Vision projector (mmproj GGUF) for multimodal models, relative to the models directory.'),
  specType: str(
    'Speculative decoding. Needs specDraftModel — except draft-mtp with a model that has a built-in MTP head (e.g. Qwen4); the server checks that in the GGUF file.',
    { enum: [...SPEC_TYPES] },
  ),
  specDraftModel: str(
    'Draft model for speculative decoding, relative to the models directory. Leave empty with draft-mtp when the model contains the MTP head itself.',
  ),
  specDraftNMax: int('--spec-draft-n-max; the llama.cpp default is 3, for MTP 2 is usually fastest.', { minimum: 1, maximum: 64 }),
  apiKey: str('API key for llama-server. If omitted, one is generated and returned.'),
  extraArgs: str(
    'Additional llama-server arguments. Leave empty: flash attention and no-mmap are then set automatically to match the image — required on Strix Halo.',
  ),
  rpcPeers: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 32,
    description: 'RPC workers on other machines as "host:port", to spread one model across several boxes. They must be running first.',
  },
}

/**
 * A Loom server's fields. Loom serves a package (model-specific GPU programs
 * plus a GGUF) instead of a bare GGUF, and has no context, layer or thread
 * settings: the package fixes them.
 */
const loomSpec = {
  image: image(`Image reference. If omitted: ${IMAGE_REPO}:loom.`),
  modelPath: str('Loom package relative to the models directory: the "path" field from list_loom_packages.'),
  port: port('Host port on which the Loom server becomes reachable (always 11434 inside the container).'),
  loomPreset: str('Preset of the package. Only needed when list_loom_packages names several.'),
  apiKey: str('API key. If omitted, one is generated and returned.'),
  extraArgs: str('Additional loom-serve arguments. Normally empty.'),
}

/** The media API settings an agent may change, as configure_media_api takes them. */
const mediaSettings = {
  name: str('Container name, default "media-api".'),
  image: image('Image reference, the Media API image (tag :media-api).'),
  port: port(`Host port, default ${MEDIA_PORT}.`),
  bindAddress: str(
    'IPv4 address on which the port is published. Default 127.0.0.1 — the service speaks plain HTTP; access from outside belongs behind a TLS reverse proxy.',
  ),
  publicUrl: str('Address of a reverse proxy in front of the service (for the playground link), e.g. "https://media.box.lan". Empty: none.'),
  modelsDir: str('Absolute path of the model tree. Empty: the Media API models directory from the settings (mediaModelsDir).'),
  modelsReadOnly: bool('Mount the model tree read-only (default and recommended).'),
  dataDir: str('Absolute path for results, uploads and job state.'),
  backend: str('"real" (GPU) or "mock" (no GPU and no models, returns test images).', { enum: [...MEDIA_BACKENDS] }),
  allowDownloads: bool('The service downloads missing models itself on the first job. Needs modelsReadOnly=false; discouraged — use fetch_media_models instead.'),
  memoryCheck: str('Memory check before a model is loaded.', { enum: [...MEDIA_MEMORY_CHECKS] }),
  memoryReserveGb: { type: 'number', minimum: 0, maximum: 1024, description: 'Reserve in GB that must stay free.' },
  disableMmap: bool('Copy weights instead of mapping them (default).'),
  logLevel: str('Log level of the service.', { enum: [...MEDIA_LOG_LEVELS] }),
  cookieSecure: bool('Session cookie over HTTPS only — turn on behind a TLS reverse proxy.'),
  allowXApiKey: bool('Accept the X-API-Key header in addition to "Authorization: Bearer".'),
  corsOrigins: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 16,
    description: 'Explicit http(s) origins for CORS, e.g. ["https://app.lan"]. Never "*".',
  },
  sessionTtlHours: int('Lifetime of a playground session in hours.', { minimum: 1, maximum: 720 }),
  limits: obj(
    Object.fromEntries(
      MEDIA_LIMITS.map((l) => [
        l.key,
        { type: ['number', 'null'], minimum: l.min, maximum: l.max, description: `${l.label}; null = the service's default.` },
      ]),
    ),
  ),
  autostart: bool('Start automatically when the box boots (like a profile\'s autostart; a start does not change it).'),
}

/** The standard service ports the network page always manages, as prose. */
const standardPorts = STANDARD_SERVICE_PORTS.map((p) => `${p.port} (${p.purpose.replace(' (default port)', '')})`).join(', ')

/* --------------------------------- helpers --------------------------------- */

async function settings(api) {
  return (await api('GET', '/settings')).settings
}

/** Fill what a person would leave at its default in the dialog. */
async function withServerDefaults(api, spec) {
  const s = await settings(api)
  return {
    image: s.defaultImage,
    ctxSize: s.defaultCtxSize,
    gpuLayers: s.defaultGpuLayers,
    threads: s.defaultThreads,
    ...spec,
  }
}

/** A profile's engine; Loom profiles take a package as modelPath. */
const profileEngine = {
  engine: str('"llama" (default) or "loom". With "loom", modelPath is a Loom package from list_loom_packages, and ctxSize, gpuLayers, threads, specType and mmprojPath do not apply.', {
    enum: [ENGINE.llama, ENGINE.loom],
  }),
  loomPreset: loomSpec.loomPreset,
}

/** Profile defaults: the settings' for llama-server, the Loom image for Loom. */
async function withProfileDefaults(api, args) {
  const filled = await withServerDefaults(api, args)
  if (args.engine === ENGINE.loom && !args.image) filled.image = `${IMAGE_REPO}:loom`
  return filled
}

/** A profile by ID or by name — agents remember names, the API wants IDs. */
async function findProfile(api, ref) {
  const { profiles } = await api('GET', '/profiles')
  const profile = profiles.find((p) => p.id === ref) ?? profiles.find((p) => p.name === ref)
  if (!profile) {
    throw new ToolError(
      `No profile “${ref}”. Existing: ${profiles.map((p) => p.name).join(', ') || 'none'}.`,
      { status: 404, code: 'not_found' },
    )
  }
  return profile
}

/** Log entries come out of the ring buffer as {seq, value}. */
const logLines = (logs, tail) => (logs ?? []).map((e) => e?.value ?? e).slice(-tail)

/** The monitor snapshot minus ten minutes of sparkline samples. */
function withoutHistory(snapshot) {
  const { history: _history, ...rest } = snapshot
  return rest
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ---------------------------------- tools ---------------------------------- */

export const tools = [
  /* ------------------------------- overview ------------------------------- */
  {
    name: 'get_overview',
    title: 'Overview',
    description:
      'The best starting point: memory, GPU, load, all managed containers (llama-server, RPC workers, Media API) and running jobs in one call.',
    inputSchema: obj(),
    annotations: READ,
    async run(_args, api) {
      const [system, { servers }, { jobs }] = await Promise.all([
        api('GET', '/system'),
        api('GET', '/servers'),
        api('GET', '/jobs'),
      ])
      return {
        system: withoutHistory(system),
        servers,
        activeJobs: jobs.filter((j) => !JOB_FINISHED_STATUS.includes(j.status)),
      }
    },
  },
  {
    name: 'get_system_status',
    title: 'System status',
    description: 'Current readings: CPU, RAM, GPU memory (VRAM/GTT), temperatures, disk, container statistics and the last autostart run.',
    inputSchema: obj(),
    annotations: READ,
    run: async (_args, api) => withoutHistory(await api('GET', '/system')),
  },
  {
    name: 'get_system_info',
    title: 'System information',
    description: 'Kernel, boot parameters, versions of podman/python/hf/git/Node, repository path and the version of this application.',
    inputSchema: obj(),
    annotations: READ,
    async run(_args, api) {
      const [info, version] = await Promise.all([api('GET', '/system/info'), api('GET', '/version')])
      return { ...info, app: version }
    },
  },
  {
    name: 'restart_webui',
    title: 'Restart web interface',
    description:
      'Restarts this service (only under systemd). Running containers are not affected; running downloads stop and can be continued afterwards with resume_download. The MCP connection is gone for a few seconds.',
    inputSchema: obj(),
    annotations: DESTRUCTIVE,
    run: (_args, api) => api('POST', '/system/restart'),
  },

  /* -------------------------------- servers -------------------------------- */
  {
    name: 'list_servers',
    title: 'List servers',
    description: 'All managed containers with role (server, rpc, media), for servers the engine (llama, loom), state, port, model and image.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/servers'),
  },
  {
    name: 'get_server',
    title: 'Server details',
    description: 'Details of one container, including all start parameters.',
    inputSchema: obj({ name }, ['name']),
    annotations: READ,
    run: ({ name }, api) => api('GET', `/servers/${enc(name)}`),
  },
  {
    name: 'get_server_health',
    title: 'Server health',
    description:
      'Checks whether a container responds: /health for llama-server (shows whether the model is loaded) and for a Loom server (which opens its port only after loading; until then loading=true), /healthz for the Media API, TCP for an RPC worker.',
    inputSchema: obj({ name }, ['name']),
    annotations: READ,
    run: ({ name }, api) => api('GET', `/servers/${enc(name)}/health`),
  },
  {
    name: 'get_server_logs',
    title: 'Server log',
    description: 'The last lines of a container\'s log. The first place to look when a server does not come up.',
    inputSchema: obj({ name, tail: int('Number of lines, default 200.', { minimum: 1, maximum: 5000 }) }, [
      'name',
    ]),
    annotations: READ,
    run: ({ name, tail = 200 }, api) => api('GET', `/servers/${enc(name)}/logs`, { query: { tail } }),
  },
  {
    name: 'create_llama_server',
    title: 'Start llama-server',
    description:
      'Creates and starts a llama-server container for a GGUF model. Values not given come from the settings. The response contains the API key. Afterwards check with get_server_health whether the model is loaded. For recurring configurations, create a profile (create_profile) and use launch_profile instead.',
    inputSchema: obj({ name, ...llamaSpec, replace }, ['name', 'modelPath', 'port']),
    annotations: WRITE,
    async run({ replace = false, ...spec }, api) {
      return api('POST', '/servers', { body: { ...(await withServerDefaults(api, spec)), replace } })
    },
  },
  {
    name: 'create_loom_server',
    title: 'Start Loom server',
    description:
      'Creates and starts a server with AMD\'s Loom for a Loom package (list_loom_packages). Considerably faster than llama-server for Qwen4. Requests must name the container name as "model" — Loom rejects other names. The response contains the API key; a Loom server is reachable only after the model has loaded (get_server_health).',
    inputSchema: obj({ name, ...loomSpec, replace }, ['name', 'modelPath', 'port']),
    annotations: WRITE,
    run: ({ replace = false, ...spec }, api) =>
      api('POST', '/servers', { body: { image: `${IMAGE_REPO}:loom`, ...spec, engine: ENGINE.loom, replace } }),
  },
  {
    name: 'create_rpc_worker',
    title: 'Start RPC worker',
    description:
      'Starts a ggml rpc-server that lends this box\'s GPU to a llama-server on another machine. Caution: RPC has no authentication — only on trusted networks; restrict the port to the cluster network with add_firewall_rule.',
    inputSchema: obj(
      {
        name,
        image: image('Image reference, a llama-server image (e.g. :vulkan-radv).'),
        port: port(`Host port, default ${RPC_PORT}.`),
        bindAddress: str('Address the worker listens on, e.g. the IP in the cluster network. Default: all.'),
        replace,
      },
      ['name', 'image'],
    ),
    annotations: WRITE,
    run: (args, api) => api('POST', '/servers', { body: { role: 'rpc', ...args } }),
  },
  ...['start', 'stop', 'restart'].map((action) => ({
    name: `${action}_server`,
    title: { start: 'Start server', stop: 'Stop server', restart: 'Restart server' }[action],
    description: {
      start: 'Starts a stopped container that already exists.',
      stop: 'Stops a container. It stays in place and can be started again with start_server; its memory is freed.',
      restart: 'Restarts a container, e.g. after a crash or to free its memory.',
    }[action],
    inputSchema: obj({ name }, ['name']),
    annotations: action === 'start' ? WRITE : DESTRUCTIVE,
    run: ({ name }, api) => api('POST', `/servers/${enc(name)}/${action}`),
  })),
  {
    name: 'delete_server',
    title: 'Remove server',
    description: 'Stops and removes a container. Model files and profiles are kept.',
    inputSchema: obj({ name }, ['name']),
    annotations: DESTRUCTIVE,
    run: ({ name }, api) => api('DELETE', `/servers/${enc(name)}`),
  },
  {
    name: 'get_rpc_cache',
    title: 'Show RPC cache',
    description: 'Size of an RPC worker\'s tensor cache.',
    inputSchema: obj({ name }, ['name']),
    annotations: READ,
    run: ({ name }, api) => api('GET', `/servers/${enc(name)}/cache`),
  },
  {
    name: 'clear_rpc_cache',
    title: 'Clear RPC cache',
    description: 'Clears an RPC worker\'s tensor cache.',
    inputSchema: obj({ name }, ['name']),
    annotations: DESTRUCTIVE,
    run: ({ name }, api) => api('DELETE', `/servers/${enc(name)}/cache`),
  },
  {
    name: 'save_server_as_profile',
    title: 'Save server as profile',
    description: 'Creates a profile with the same settings from a running llama-server.',
    inputSchema: obj(
      {
        name,
        profileName: str('Name of the profile. Default: the container name.'),
        autostart: bool('Start the profile automatically when the box boots. Default: false.'),
      },
      ['name'],
    ),
    annotations: WRITE,
    async run({ name, profileName, autostart = false }, api) {
      const { profile } = await api('GET', `/servers/${enc(name)}/profile-draft`)
      return api('POST', '/profiles', {
        body: { ...profile, name: profileName || profile.name, autostart },
      })
    },
  },

  /* -------------------------------- profiles -------------------------------- */
  {
    name: 'list_profiles',
    title: 'List profiles',
    description: 'Saved llama-server configurations, including the autostart flag and API key.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/profiles'),
  },
  {
    name: 'create_profile',
    title: 'Create profile',
    description: 'Saves a llama-server configuration under a name. Values not given come from the settings. Starts nothing yet — use launch_profile for that.',
    inputSchema: obj(
      {
        name: str('Profile name, also the container name on start.'),
        ...llamaSpec,
        ...profileEngine,
        autostart: bool('Start automatically when the box boots. Default: false.'),
      },
      ['name', 'modelPath', 'port'],
    ),
    annotations: WRITE,
    run: async (args, api) => api('POST', '/profiles', { body: await withProfileDefaults(api, args) }),
  },
  {
    name: 'update_profile',
    title: 'Edit profile',
    description: 'Changes individual fields of a profile; all others stay. A running container picks up the change only with launch_profile and replace=true.',
    inputSchema: obj(
      {
        profile: str('ID or name of the profile.'),
        name: str('New profile name.'),
        ...llamaSpec,
        ...profileEngine,
        autostart: bool('Start automatically when the box boots.'),
      },
      ['profile'],
    ),
    annotations: WRITE,
    async run({ profile: ref, ...patch }, api) {
      const { id, createdAt: _c, updatedAt: _u, ...current } = await findProfile(api, ref)
      return api('PUT', `/profiles/${enc(id)}`, { body: { ...current, ...patch } })
    },
  },
  {
    name: 'delete_profile',
    title: 'Delete profile',
    description: 'Deletes a profile. A running container of it is not affected.',
    inputSchema: obj({ profile: str('ID or name of the profile.') }, ['profile']),
    annotations: DESTRUCTIVE,
    async run({ profile: ref }, api) {
      const { id } = await findProfile(api, ref)
      return api('DELETE', `/profiles/${enc(id)}`)
    },
  },
  {
    name: 'launch_profile',
    title: 'Start profile',
    description: 'Starts a profile\'s llama-server. With replace=true an existing container of the same name is replaced (needed after update_profile).',
    inputSchema: obj({ profile: str('ID or name of the profile.'), replace }, ['profile']),
    annotations: WRITE,
    async run({ profile: ref, replace = false }, api) {
      const { id } = await findProfile(api, ref)
      return api('POST', `/profiles/${enc(id)}/launch`, { body: { replace } })
    },
  },
  {
    name: 'run_autostart',
    title: 'Run autostart',
    description: 'Immediately starts all autostart profiles that are not running — the same as happens when the box boots.',
    inputSchema: obj(),
    annotations: WRITE,
    run: (_args, api) => api('POST', '/profiles/reconcile'),
  },

  /* --------------------------------- models --------------------------------- */
  {
    name: 'list_models',
    title: 'List GGUF models',
    description:
      'All GGUF models in the models directory, grouped by quantization, plus vision projectors and free disk space. "key" is used for deleting, the file paths (rel) for starting.',
    inputSchema: obj({ refresh: bool('Rescan the directory instead of using the cache.') }),
    annotations: READ,
    run: ({ refresh }, api) => (refresh ? api('POST', '/models/refresh') : api('GET', '/models')),
  },
  {
    name: 'list_loom_packages',
    title: 'List Loom packages',
    description:
      'The Loom packages in the models directory (installed with loom-fetch): path (for create_loom_server), model ID, presets and size of the weights.',
    inputSchema: obj({}),
    annotations: READ,
    run: (_args, api) => api('GET', '/models/loom'),
  },
  {
    name: 'search_loom_catalog',
    title: 'Search Loom packages',
    description:
      'Searches installable Loom packages (from loom-fun on Hugging Face, for Strix Halo), sorted by downloads. Details with get_loom_package_info, install with fetch_loom_package.',
    inputSchema: obj({ q: str('Search term, e.g. "qwen4". Empty: all.') }),
    annotations: ONLINE_READ,
    run: ({ q }, api) => api('GET', '/models/loom/catalog', { query: q ? { q } : {} }),
  },
  {
    name: 'get_loom_package_info',
    title: 'Show Loom package',
    description: 'Presets (with context size), model, base GGUF and the measured Strix Halo figures of a Loom package, before downloading it.',
    inputSchema: obj({ repo: str('Repository, e.g. "loom-fun/Qwen-Qwen4-35B-A3B-loom".') }, ['repo']),
    annotations: ONLINE_READ,
    run: ({ repo }, api) => api('GET', '/models/loom/info', { query: { repo } }),
  },
  {
    name: 'fetch_loom_package',
    title: 'Download Loom package',
    description:
      'Installs a Loom package as a job under loom/<name> in the models directory. hf download brings the large GGUF files into the normal model tree (files already there are reused), loom-fetch links them in with hard links. Progress with get_job; afterwards create_loom_server.',
    inputSchema: obj(
      {
        repo: str('Repository from loom-fun, e.g. "loom-fun/Qwen-Qwen4-35B-A3B-loom".'),
        preset: str('Preset, needed when the package has several (get_loom_package_info).'),
        name: str('Directory name under loom/. Default: the repository name without "-loom".'),
      },
      ['repo'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/models/loom/fetch', { body: args }),
  },
  {
    name: 'check_loom_conversion',
    title: 'Check own GGUF for Loom',
    description:
      'Checks whether a GGUF from the models directory (e.g. an abliterated or fine-tuned model) runs with a Loom package as template: "copy" = same tensor layout, lossless; "requantize" = other types, gets requantized (needs a precise source such as Q8_0); "incompatible" = other architecture. Reads headers only.',
    inputSchema: obj(
      {
        repo: str('Template: Loom package from loom-fun for the same base model.'),
        preset: str('Preset of the template, needed when there are several.'),
        source: str('First GGUF file of the source relative to the models directory (list_models, field "primary").'),
      },
      ['repo', 'source'],
    ),
    annotations: ONLINE_READ,
    run: (args, api) => api('POST', '/models/loom/convert/check', { body: args }),
  },
  {
    name: 'convert_to_loom_package',
    title: 'Convert own GGUF to Loom package',
    description:
      'Builds a Loom package as a job from an own GGUF with a loom-fun package as template (run check_loom_conversion first). Quality is checked by KL divergence against the source; for that the model must fit into free memory (stop running servers first). Afterwards create_loom_server.',
    inputSchema: obj(
      {
        repo: str('Template: Loom package from loom-fun.'),
        preset: str('Preset of the template, needed when there are several.'),
        source: str('First GGUF file of the source relative to the models directory.'),
        name: str('Directory name under loom/.'),
        verify: bool('Quality check by KL divergence (default: true).'),
      },
      ['repo', 'source', 'name'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/models/loom/convert', { body: args }),
  },
  {
    name: 'delete_loom_package',
    title: 'Delete Loom package',
    description:
      'Deletes an installed Loom package (path from list_loom_packages). Refused while a Loom server uses it. GGUF files the package shares with the model tree stay there.',
    inputSchema: obj({ path: str('Package path, e.g. "loom/Qwen-Qwen4-35B-A3B".') }, ['path']),
    annotations: DESTRUCTIVE,
    run: ({ path }, api) => api('DELETE', '/models/loom', { query: { path } }),
  },
  {
    name: 'delete_model',
    title: 'Delete model',
    description:
      'Deletes a model (all parts) or a vision projector from disk. Fails when a server uses it — unless force=true, in which case those servers are stopped first.',
    inputSchema: obj(
      {
        key: str('The "key" of a group from list_models or the path of a vision projector.'),
        force: bool('Stop the servers using the model first.'),
      },
      ['key'],
    ),
    annotations: DESTRUCTIVE,
    run: ({ key, force = false }, api) => api('DELETE', '/models', { query: { key, force: force || undefined } }),
  },
  {
    name: 'estimate_vram',
    title: 'Estimate memory use',
    description:
      'Estimates a model\'s GPU memory use for one or more context sizes. The box has up to 124 GiB of unified memory.',
    inputSchema: obj(
      {
        path: str('GGUF relative to the models directory: "primary" from list_models.'),
        contexts: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          description: 'Context sizes, e.g. [32768, 65536, 131072].',
        },
        overhead: { type: 'number', minimum: 0, maximum: 64, description: 'Overhead in GiB, default 2.' },
      },
      ['path'],
    ),
    annotations: READ,
    run: ({ path, contexts, overhead }, api) =>
      api('GET', '/models/estimate', { query: { path, contexts: contexts?.join(','), overhead } }),
  },
  {
    name: 'search_huggingface',
    title: 'Search Hugging Face',
    description: 'Searches GGUF repositories on Hugging Face.',
    inputSchema: obj(
      {
        query: str('Search term, e.g. "Qwen3 GGUF".'),
        limit: int('Maximum number of results, default 30.', { minimum: 1, maximum: 50 }),
      },
      ['query'],
    ),
    annotations: ONLINE_READ,
    run: ({ query, limit }, api) => api('GET', '/models/hf/search', { query: { q: query, limit } }),
  },
  {
    name: 'list_huggingface_files',
    title: 'Files of a Hugging Face repository',
    description: 'Lists the GGUF files of a Hugging Face repository, grouped by quantization, with sizes.',
    inputSchema: obj(
      {
        repo: str('Repository, e.g. "unsloth/Qwen3-30B-A3B-GGUF".'),
        revision: str('Branch or commit, default "main".'),
      },
      ['repo'],
    ),
    annotations: ONLINE_READ,
    run: ({ repo, revision }, api) => api('GET', '/models/hf/files', { query: { repo, revision } }),
  },
  {
    name: 'download_model',
    title: 'Download model',
    description:
      'Starts a download from Hugging Face as a background job. For multi-part models, list all parts. Follow progress with get_job/wait_for_job.',
    inputSchema: obj(
      {
        repo: str('Repository, e.g. "unsloth/Qwen3-30B-A3B-GGUF".'),
        include: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 500,
          description: 'Exact file paths ("path") from list_huggingface_files — no patterns.',
        },
        revision: str('Branch or commit, default "main".'),
        targetSubdir: str('Subdirectory in the models directory. Default: derived from the repository name.'),
      },
      ['repo', 'include'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/models/downloads', { body: args }),
  },
  {
    name: 'resume_download',
    title: 'Resume download',
    description: 'Resumes a cancelled, failed or interrupted model download. Parts already downloaded are kept.',
    inputSchema: obj({ jobId: str('ID of the old download job.') }, ['jobId']),
    annotations: ONLINE_WRITE,
    run: ({ jobId }, api) => api('POST', `/models/downloads/${enc(jobId)}/resume`),
  },

  /* -------------------------------- Media API -------------------------------- */
  {
    name: 'get_media_api',
    title: 'Media API: status',
    description:
      'The Media API (image and video generation: Qwen-Image-2512, Qwen-Image-Edit-2511, MiniMax-H3) at a glance: settings, container, health, loaded model, recent jobs and drift. Keys appear only as fingerprints; they can be changed only in the browser.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/media'),
  },
  {
    name: 'configure_media_api',
    title: 'Configure Media API',
    description:
      'Changes individual settings of the Media API, advanced ones included; settings not named stay. A running container picks them up only after it has been explicitly removed with delete_server and created again with create_media_api.',
    inputSchema: obj(mediaSettings),
    annotations: WRITE,
    async run(patch, api) {
      // Limits are one object in the API; merge so naming one keeps the others.
      if (patch.limits) {
        const { config } = await api('GET', '/media')
        patch = { ...patch, limits: { ...config.limits, ...patch.limits } }
      }
      return api('PUT', '/media/config', { body: patch })
    },
  },
  {
    name: 'create_media_api',
    title: 'Start Media API',
    description:
      'Creates exactly one Media API container and starts it — the same as “Start Media API” on the Servers page: no capabilities, models read-only, keys as files. Values not given come from the stored settings; the given ones are stored only once the container is verifiably running. Missing keys are generated but never returned. An existing media container is never replaced directly: call delete_server explicitly first. Afterwards start_server, stop_server, restart_server, delete_server, get_server_logs and get_server_health work with the container name.',
    inputSchema: obj({
      name: str('Container name. If omitted: the stored one, default "media-api".'),
      port: port(`Host port. If omitted: the stored one, default ${MEDIA_PORT}.`),
      bindAddress: str(
        'IPv4 address on which the port is published: "127.0.0.1" this box only (default), "0.0.0.0" reachable on the network.',
      ),
    }),
    annotations: WRITE,
    run: (args, api) => api('POST', '/servers', { body: { ...args, role: 'media', replace: false } }),
  },
  {
    name: 'list_media_models',
    title: 'Media API models',
    description:
      'The curated Media API models (Qwen-Image-2512, Qwen-Image-Edit-2511, MiniMax-H3) with their profiles — tasks, estimated memory use, status —, which are complete on disk (also per task) and which files are missing. Unsupported profiles state their reason.',
    inputSchema: obj({ refresh: bool('Rescan instead of using the short-lived cache.') }),
    annotations: READ,
    run: ({ refresh }, api) => (refresh ? api('POST', '/media/models/refresh') : api('GET', '/media/models')),
  },
  {
    name: 'fetch_media_models',
    title: 'Download Media API models',
    description:
      'Downloads a profile\'s missing files from the pinned Hugging Face revisions, as a background job in a throwaway container; the service keeps its read-only mount and sees the files without a restart. One download at a time. Progress with get_job/wait_for_job. Caution, large: Qwen profiles around 40 GB, MiniMax-H3 considerably more.',
    inputSchema: obj(
      {
        model: str('Model ID from list_media_models, e.g. "qwen-image-2512".'),
        profile: str('Profile ID. If omitted: the model\'s default profile.'),
        task: str('Only the files for this task, e.g. "text-to-video" (saves the reference partition for MiniMax-H3).'),
      },
      ['model'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/media/fetch', { body: args }),
  },
  {
    name: 'remove_media_model',
    title: 'Delete Media API model',
    description:
      'Deletes a profile\'s files from the Media API models directory — only what the image\'s registry assigns to this profile, including download leftovers. Files used by another complete profile (shared base, VAE, text encoder) stay. Refused while a download runs or while the running service has an open job with the model or cannot be asked. With dryRun=true only shows what would be deleted and what kept.',
    inputSchema: obj(
      {
        model: str('Model ID from list_media_models, e.g. "qwen-image-2512".'),
        profile: str('Profile ID, e.g. "bf16".'),
        dryRun: bool('Only show the plan, delete nothing.'),
      },
      ['model', 'profile'],
    ),
    annotations: DESTRUCTIVE,
    run: ({ model, profile, dryRun }, api) =>
      dryRun
        ? api('GET', `/media/models/${enc(model)}/profiles/${enc(profile)}/removal`)
        : api('DELETE', `/media/models/${enc(model)}/profiles/${enc(profile)}`),
  },
  {
    name: 'resume_media_fetch',
    title: 'Resume Media API download',
    description: 'Resumes a cancelled, failed or interrupted Media API download; what is already there is kept.',
    inputSchema: obj({ jobId: str('ID of the old download job.') }, ['jobId']),
    annotations: ONLINE_WRITE,
    run: ({ jobId }, api) => api('POST', `/media/fetch/${enc(jobId)}/resume`),
  },

  /* --------------------------------- images --------------------------------- */
  {
    name: 'list_images',
    title: 'List images',
    description: 'Available container images (llama-server backends such as vulkan-radv, rocm-10.2 and the Media API): present locally or not, update available, detected arguments.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/images'),
  },
  {
    name: 'pull_image',
    title: 'Pull image',
    description: 'Pulls an image or its newest version as a background job. Running containers use the new image only after replace.',
    inputSchema: obj({ ref: image('Image reference from list_images.') }, ['ref']),
    annotations: ONLINE_WRITE,
    run: ({ ref }, api) => api('POST', '/images/pull', { body: { ref } }),
  },
  {
    name: 'check_image_updates',
    title: 'Check for image updates',
    description: 'Asks the registry right away for new builds of all images.',
    inputSchema: obj(),
    annotations: ONLINE_READ,
    run: (_args, api) => api('POST', '/images/check-updates'),
  },
  {
    name: 'redetect_image_args',
    title: 'Detect image arguments again',
    description: 'Detects again how an image\'s llama-server spells flash attention and no-mmap. Only needed when servers abort with an argument error.',
    inputSchema: obj({ ref: image('Image reference.') }, ['ref']),
    annotations: WRITE,
    run: ({ ref }, api) => api('POST', '/images/redetect', { query: { ref } }),
  },
  {
    name: 'delete_image',
    title: 'Remove image',
    description: 'Removes a local image. Fails while a container uses it.',
    inputSchema: obj({ ref: image('Image reference.') }, ['ref']),
    annotations: DESTRUCTIVE,
    run: ({ ref }, api) => api('DELETE', '/images', { query: { ref } }),
  },

  /* ---------------------------------- jobs ---------------------------------- */
  {
    name: 'list_jobs',
    title: 'List jobs',
    description: 'Background jobs: downloads, image pulls, argument detection, app updates. Newest first.',
    inputSchema: obj({
      type: str('Only jobs of this type.', { enum: [...JOB_TYPE] }),
      status: str('Only jobs with this status.', { enum: [...JOB_STATUS] }),
    }),
    annotations: READ,
    run: ({ type, status }, api) => api('GET', '/jobs', { query: { type, status } }),
  },
  {
    name: 'get_job',
    title: 'Job details',
    description: 'Status, progress and the last log lines of a job.',
    inputSchema: obj(
      {
        id: str('Job ID.'),
        logTail: int('Number of log lines, default 50.', { minimum: 0, maximum: 2000 }),
      },
      ['id'],
    ),
    annotations: READ,
    async run({ id, logTail = 50 }, api) {
      const { job, logs } = await api('GET', `/jobs/${enc(id)}`)
      return { job, logs: logLines(logs, logTail) }
    },
  },
  {
    name: 'wait_for_job',
    title: 'Wait for job',
    description:
      'Waits until a job has finished, at most timeoutSeconds, and then returns its state. Call repeatedly for long downloads.',
    inputSchema: obj(
      {
        id: str('Job ID.'),
        // Clients abort a tool call after about 60 s by default.
        timeoutSeconds: int('Wait at most this long, default 45.', { minimum: 1, maximum: 55 }),
      },
      ['id'],
    ),
    annotations: READ,
    async run({ id, timeoutSeconds = 45 }, api) {
      const deadline = Date.now() + timeoutSeconds * 1000
      for (;;) {
        const { job, logs } = await api('GET', `/jobs/${enc(id)}`)
        const finished = JOB_FINISHED_STATUS.includes(job.status)
        if (finished || Date.now() >= deadline) {
          return { finished, job, logs: logLines(logs, 20) }
        }
        await sleep(Math.min(2000, Math.max(0, deadline - Date.now())))
      }
    },
  },
  {
    name: 'cancel_job',
    title: 'Cancel job',
    description: 'Cancels a running or queued job, or removes a finished one from the list.',
    inputSchema: obj({ id: str('Job ID.') }, ['id']),
    annotations: DESTRUCTIVE,
    run: ({ id }, api) => api('DELETE', `/jobs/${enc(id)}`),
  },

  /* --------------------------------- network --------------------------------- */
  {
    name: 'get_network',
    title: 'Network and firewall',
    description: `Network interfaces, firewalld status and which ports the managed services need — open, let through for certain networks only, or closed. Besides the web interface and every managed container, the default ports ${standardPorts} are always on the list.`,
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/network'),
  },
  {
    name: 'open_firewall_port',
    title: 'Open port',
    description: `Opens a port in firewalld for everyone — only ports of managed services (get_network), among them ${standardPorts}. For RPC workers (no authentication) and the Media API (plain HTTP) prefer add_firewall_rule with a source network.`,
    inputSchema: obj(
      { port: port('Port.'), protocol: str('Default tcp.', { enum: ['tcp', 'udp'] }) },
      ['port'],
    ),
    annotations: WRITE,
    run: ({ port, protocol }, api) => api('POST', '/network/firewall/ports', { body: { port, protocol } }),
  },
  {
    name: 'close_firewall_port',
    title: 'Close port',
    description: 'Closes a port in firewalld. Only for ports that belong to a managed service.',
    inputSchema: obj(
      { port: port('Port.'), protocol: str('Default tcp.', { enum: ['tcp', 'udp'] }) },
      ['port'],
    ),
    annotations: DESTRUCTIVE,
    run: ({ port, protocol }, api) =>
      api('DELETE', '/network/firewall/ports', { query: { port, protocol } }),
  },
  {
    name: 'add_firewall_rule',
    title: 'Allow port for a network',
    description: `Lets a managed service's port through for one source network only (firewalld rich rule), e.g. the RPC port for the cluster network or ${MEDIA_PORT} for the Media API's clients.`,
    inputSchema: obj(
      {
        port: port('Port.'),
        protocol: str('Default tcp.', { enum: ['tcp', 'udp'] }),
        source: str('Source address or network in CIDR notation, e.g. "10.0.0.0/24".'),
      },
      ['port', 'source'],
    ),
    annotations: WRITE,
    run: (args, api) => api('POST', '/network/firewall/rules', { body: args }),
  },
  {
    name: 'remove_firewall_rule',
    title: 'Remove network rule',
    description: 'Removes a rich rule. get_network gives the exact text under ports[].sources[].raw.',
    inputSchema: obj({ rule: str('The rule verbatim as firewalld prints it.') }, ['rule']),
    annotations: DESTRUCTIVE,
    run: ({ rule }, api) => api('DELETE', '/network/firewall/rules', { query: { rule } }),
  },

  /* -------------------------------- settings -------------------------------- */
  {
    name: 'get_settings',
    title: 'Read settings',
    description: 'Directories, defaults for new servers, download and image options. The Hugging Face token is never returned, only whether it is set.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/settings'),
  },
  {
    name: 'update_settings',
    title: 'Change settings',
    description: 'Changes individual settings; settings not named stay. bindAddress and port take effect only after restart_webui.',
    inputSchema: obj({
      modelsDir: str('Absolute path of the GGUF models directory.'),
      mediaModelsDir: str('Absolute path of the Media API model tree (default ~/media-api-models).'),
      bindAddress: str('Address the web interface listens on.'),
      port: port('Port of the web interface.'),
      defaultImage: image('Default image for new servers.'),
      defaultCtxSize: int('Default context size.', { minimum: 256, maximum: 4_000_000 }),
      defaultGpuLayers: int('Default GPU layers.', { minimum: 0, maximum: 9999 }),
      defaultThreads: int('Default threads.', { minimum: 1, maximum: 512 }),
      maxConcurrentDownloads: int('Parallel downloads.', { minimum: 1, maximum: 3 }),
      allowCustomImages: bool('Allow arbitrary image references. Full trust: media images also decide checks and download sources through their code and registry profiles; containers also get /dev/kfd.'),
      imageCheckIntervalHours: int('Interval of the automatic image check.', { minimum: 1, maximum: 168 }),
      useHfTransfer: bool('Use hf_transfer for downloads.'),
      disableXet: bool('Turn off Xet and force plain HTTPS (helps when downloads hang at 0 %).'),
      hfToken: str('Hugging Face token for gated repositories. Stored, but never returned again.'),
    }),
    annotations: WRITE,
    run: (patch, api) => api('PUT', '/settings', { body: patch }),
  },
  {
    name: 'clear_hf_token',
    title: 'Remove Hugging Face token',
    description: 'Removes the stored Hugging Face token.',
    inputSchema: obj(),
    annotations: DESTRUCTIVE,
    run: (_args, api) => api('DELETE', '/settings/hf-token'),
  },

  /* --------------------------------- updates --------------------------------- */
  {
    name: 'get_app_update_status',
    title: 'App update status',
    description: 'Whether an update is available for this application (the Git repository), when the remote was last checked (checkedAt), and the log of the last update.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/updates/app'),
  },
  {
    name: 'check_app_update',
    title: 'Check for app update',
    description: 'Fetches the latest state from the Git remote and compares.',
    inputSchema: obj(),
    annotations: ONLINE_READ,
    run: (_args, api) => api('POST', '/updates/app/check'),
  },
  {
    name: 'apply_app_update',
    title: 'Apply app update',
    description: 'Applies the update as a job and restarts the service afterwards. Running containers are not affected; the MCP connection is gone briefly.',
    inputSchema: obj(),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
    run: (_args, api) => api('POST', '/updates/app/apply'),
  },
]

export const instructions = `Controls an AMD Strix Halo box (Ryzen AI Max, up to 124 GiB of memory shared by CPU and GPU): llama-server containers for GGUF models, RPC workers for distributed inference, the Media API for image and video generation, the model directories, images, firewall and settings.

Approach:
- Start with get_overview.
- Start a model: list_models → estimate_vram for the desired context size → create_llama_server (or launch_profile) → get_server_health until the model is loaded; on problems get_server_logs.
- Get a model: search_huggingface → list_huggingface_files → download_model → wait_for_job.
- Media API: get_media_api → list_media_models → fetch_media_models → wait_for_job → create_media_api. After configure_media_api, remove an existing container explicitly with delete_server and then create it again; replacing it directly is blocked on purpose. Models are downloaded only on an explicit call, and only the curated ones. remove_media_model frees space (look first with dryRun=true at what it deletes). An agent never gets to see the Media API's API key; generation goes through its own API with the owner's key.
- Downloads, image pulls and updates run as background jobs; the call returns immediately with the job ID.
- The box sets flash attention and no-mmap itself; normally leave extraArgs empty.
- Error messages are in English and usually name the way out (e.g. which server uses a model).`
