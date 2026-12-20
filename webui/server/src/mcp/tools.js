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
const name = str('Container-Name, z. B. "qwen3" oder "media-api".')
const replace = bool('Einen vorhandenen Container gleichen Namens ersetzen. Standard: false.')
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
  image: image('Image-Referenz. Ohne Angabe: das Standard-Image aus den Einstellungen. list_images zeigt, was da ist.'),
  modelPath: str(
    'GGUF relativ zum Modellverzeichnis: das Feld "primary" einer Gruppe aus list_models (bei mehrteiligen Modellen die erste Shard-Datei).',
  ),
  port: port('Host-Port, unter dem llama-server erreichbar wird (im Container immer 11434).'),
  ctxSize: int('Kontextgröße in Tokens. Ohne Angabe: Standard aus den Einstellungen. estimate_vram hilft bei der Wahl.', {
    minimum: 256,
    maximum: 4_000_000,
  }),
  gpuLayers: int('GPU-Layer (-ngl). Ohne Angabe: Standard aus den Einstellungen, meist 999 = alle.', {
    minimum: 0,
    maximum: 9999,
  }),
  threads: int('CPU-Threads. Ohne Angabe: Standard aus den Einstellungen.', { minimum: 1, maximum: 512 }),
  mmprojPath: str('Vision-Projektor (mmproj-GGUF) für multimodale Modelle, relativ zum Modellverzeichnis.'),
  specType: str(
    'Speculative Decoding. Braucht specDraftModel — außer draft-mtp bei einem Modell mit eingebautem MTP-Kopf (z. B. Qwen4), das prüft der Server an der GGUF-Datei.',
    { enum: [...SPEC_TYPES] },
  ),
  specDraftModel: str(
    'Draft-Modell für Speculative Decoding, relativ zum Modellverzeichnis. Bei draft-mtp leer lassen, wenn das Modell den MTP-Kopf selbst enthält.',
  ),
  specDraftNMax: int('--spec-draft-n-max, Standard von llama.cpp ist 3; für MTP ist 2 meist am schnellsten.', { minimum: 1, maximum: 64 }),
  apiKey: str('API-Key für llama-server. Ohne Angabe wird einer erzeugt und zurückgegeben.'),
  extraArgs: str(
    'Zusätzliche llama-server-Argumente. Leer lassen: dann werden Flash Attention und no-mmap passend zum Image automatisch gesetzt — das ist auf Strix Halo Pflicht.',
  ),
  rpcPeers: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 32,
    description: 'RPC-Worker anderer Maschinen als "host:port", um ein Modell über mehrere Boxen zu verteilen. Müssen vorher laufen.',
  },
}

/**
 * A Loom server's fields. Loom serves a package (model-specific GPU programs
 * plus a GGUF) instead of a bare GGUF, and has no context, layer or thread
 * settings: the package fixes them.
 */
const loomSpec = {
  image: image(`Image-Referenz. Ohne Angabe: ${IMAGE_REPO}:loom.`),
  modelPath: str('Loom-Paket relativ zum Modellverzeichnis: das Feld "path" aus list_loom_packages.'),
  port: port('Host-Port, unter dem der Loom-Server erreichbar wird (im Container immer 11434).'),
  loomPreset: str('Preset des Pakets. Nur nötig, wenn list_loom_packages mehrere nennt.'),
  apiKey: str('API-Key. Ohne Angabe wird einer erzeugt und zurückgegeben.'),
  extraArgs: str('Zusätzliche loom-serve-Argumente. Normalerweise leer.'),
}

/** The media API settings an agent may change, as configure_media_api takes them. */
const mediaSettings = {
  name: str('Container-Name, Standard "media-api".'),
  image: image('Image-Referenz, das Media-API-Image (Tag :media-api).'),
  port: port(`Host-Port, Standard ${MEDIA_PORT}.`),
  bindAddress: str(
    'IPv4-Adresse, auf der der Port veröffentlicht wird. Standard 127.0.0.1 — der Dienst spricht nur HTTP; von außen gehört ein TLS-Reverse-Proxy davor.',
  ),
  publicUrl: str('Adresse eines Reverse-Proxys vor dem Dienst (für den Playground-Link), z. B. "https://media.box.lan". Leer: keiner.'),
  modelsDir: str('Absoluter Pfad des Modellbaums. Leer: das Media-Modellverzeichnis aus den Einstellungen (mediaModelsDir).'),
  modelsReadOnly: bool('Modellbaum schreibgeschützt mounten (Standard und empfohlen).'),
  dataDir: str('Absoluter Pfad für Ergebnisse, Uploads und Job-Zustand.'),
  backend: str('"real" (GPU) oder "mock" (ohne GPU und Modelle, liefert Testbilder).', { enum: [...MEDIA_BACKENDS] }),
  allowDownloads: bool('Der Dienst lädt fehlende Modelle beim ersten Auftrag selbst. Braucht modelsReadOnly=false; abgeraten — besser fetch_media_models.'),
  memoryCheck: str('Speicherprüfung vor dem Laden eines Modells.', { enum: [...MEDIA_MEMORY_CHECKS] }),
  memoryReserveGb: { type: 'number', minimum: 0, maximum: 1024, description: 'Reserve in GB, die frei bleiben muss.' },
  disableMmap: bool('Gewichte kopieren statt mappen (Standard).'),
  logLevel: str('Log-Level des Dienstes.', { enum: [...MEDIA_LOG_LEVELS] }),
  cookieSecure: bool('Sitzungs-Cookie nur über HTTPS — hinter einem TLS-Reverse-Proxy einschalten.'),
  allowXApiKey: bool('Neben "Authorization: Bearer" auch den Header X-API-Key annehmen.'),
  corsOrigins: {
    type: 'array',
    items: { type: 'string' },
    maxItems: 16,
    description: 'Explizite http(s)-Origins für CORS, z. B. ["https://app.lan"]. Nie "*".',
  },
  sessionTtlHours: int('Gültigkeit einer Playground-Sitzung in Stunden.', { minimum: 1, maximum: 720 }),
  limits: obj(
    Object.fromEntries(
      MEDIA_LIMITS.map((l) => [
        l.key,
        { type: ['number', 'null'], minimum: l.min, maximum: l.max, description: `${l.label}; null = Standard des Dienstes.` },
      ]),
    ),
  ),
  autostart: bool('Beim Booten der Box automatisch starten (wie der Autostart eines Profils; ein Start ändert ihn nicht).'),
}

/** The standard service ports the network page always manages, as prose. */
const standardPorts = STANDARD_SERVICE_PORTS.map((p) => `${p.port} (${p.purpose.replace(' (Standardport)', '')})`).join(', ')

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
  engine: str('"llama" (Standard) oder "loom". Bei "loom" ist modelPath ein Loom-Paket aus list_loom_packages, und ctxSize, gpuLayers, threads, specType und mmprojPath gelten nicht.', {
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
      `Kein Profil '${ref}'. Vorhanden: ${profiles.map((p) => p.name).join(', ') || 'keine'}.`,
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
    title: 'Überblick',
    description:
      'Der beste Einstieg: Speicher, GPU, Auslastung, alle verwalteten Container (llama-server, RPC-Worker, Media API) und laufende Jobs in einem Aufruf.',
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
    title: 'Systemstatus',
    description: 'Aktuelle Messwerte: CPU, RAM, GPU-Speicher (VRAM/GTT), Temperaturen, Platte, Container-Statistiken und der letzte Autostart-Lauf.',
    inputSchema: obj(),
    annotations: READ,
    run: async (_args, api) => withoutHistory(await api('GET', '/system')),
  },
  {
    name: 'get_system_info',
    title: 'Systeminformationen',
    description: 'Kernel, Boot-Parameter, Versionen von podman/python/hf/git/Node, Repository-Pfad und die Version dieser Anwendung.',
    inputSchema: obj(),
    annotations: READ,
    async run(_args, api) {
      const [info, version] = await Promise.all([api('GET', '/system/info'), api('GET', '/version')])
      return { ...info, app: version }
    },
  },
  {
    name: 'restart_webui',
    title: 'Webinterface neu starten',
    description:
      'Startet diesen Dienst neu (nur unter systemd). Laufende Container bleiben unberührt, laufende Downloads brechen ab und lassen sich danach mit resume_download fortsetzen. Die MCP-Verbindung ist für einige Sekunden weg.',
    inputSchema: obj(),
    annotations: DESTRUCTIVE,
    run: (_args, api) => api('POST', '/system/restart'),
  },

  /* -------------------------------- servers -------------------------------- */
  {
    name: 'list_servers',
    title: 'Container auflisten',
    description: 'Alle verwalteten Container mit Rolle (server, rpc, media), bei Servern der Engine (llama, loom), Status, Port, Modell und Image.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/servers'),
  },
  {
    name: 'get_server',
    title: 'Container-Details',
    description: 'Details zu einem Container, einschließlich aller Startparameter.',
    inputSchema: obj({ name }, ['name']),
    annotations: READ,
    run: ({ name }, api) => api('GET', `/servers/${enc(name)}`),
  },
  {
    name: 'get_server_health',
    title: 'Server-Gesundheit',
    description:
      'Fragt ab, ob ein Container antwortet: /health beim llama-server (zeigt, ob das Modell geladen ist) und beim Loom-Server (der seinen Port erst nach dem Laden öffnet; bis dahin loading=true), /healthz bei der Media API, TCP beim RPC-Worker.',
    inputSchema: obj({ name }, ['name']),
    annotations: READ,
    run: ({ name }, api) => api('GET', `/servers/${enc(name)}/health`),
  },
  {
    name: 'get_server_logs',
    title: 'Container-Log',
    description: 'Die letzten Zeilen aus dem Log eines Containers. Erste Anlaufstelle, wenn ein Server nicht hochkommt.',
    inputSchema: obj({ name, tail: int('Anzahl Zeilen, Standard 200.', { minimum: 1, maximum: 5000 }) }, [
      'name',
    ]),
    annotations: READ,
    run: ({ name, tail = 200 }, api) => api('GET', `/servers/${enc(name)}/logs`, { query: { tail } }),
  },
  {
    name: 'create_llama_server',
    title: 'llama-server starten',
    description:
      'Erzeugt und startet einen llama-server-Container für ein GGUF-Modell. Nicht angegebene Werte kommen aus den Einstellungen. Die Antwort enthält den API-Key. Danach mit get_server_health prüfen, ob das Modell geladen ist. Für wiederkehrende Konfigurationen besser ein Profil anlegen (create_profile) und launch_profile nutzen.',
    inputSchema: obj({ name, ...llamaSpec, replace }, ['name', 'modelPath', 'port']),
    annotations: WRITE,
    async run({ replace = false, ...spec }, api) {
      return api('POST', '/servers', { body: { ...(await withServerDefaults(api, spec)), replace } })
    },
  },
  {
    name: 'create_loom_server',
    title: 'Loom-Server starten',
    description:
      'Erzeugt und startet einen Server mit AMDs Loom für ein Loom-Paket (list_loom_packages). Für Qwen4 deutlich schneller als llama-server. Die Anfragen müssen als "model" den Container-Namen nennen — Loom lehnt andere Namen ab. Die Antwort enthält den API-Key; ein Loom-Server ist erst nach dem Laden des Modells erreichbar (get_server_health).',
    inputSchema: obj({ name, ...loomSpec, replace }, ['name', 'modelPath', 'port']),
    annotations: WRITE,
    run: ({ replace = false, ...spec }, api) =>
      api('POST', '/servers', { body: { image: `${IMAGE_REPO}:loom`, ...spec, engine: ENGINE.loom, replace } }),
  },
  {
    name: 'create_rpc_worker',
    title: 'RPC-Worker starten',
    description:
      'Startet einen ggml-rpc-server, der die GPU dieser Box einem llama-server auf einer anderen Maschine leiht. Achtung: RPC kennt keine Authentifizierung — nur in vertrauenswürdigen Netzen, Port per add_firewall_rule auf das Cluster-Netz beschränken.',
    inputSchema: obj(
      {
        name,
        image: image('Image-Referenz, ein llama-server-Image (z. B. :vulkan-radv).'),
        port: port(`Host-Port, Standard ${RPC_PORT}.`),
        bindAddress: str('Adresse, auf der der Worker lauscht, z. B. die IP im Cluster-Netz. Standard: alle.'),
        replace,
      },
      ['name', 'image'],
    ),
    annotations: WRITE,
    run: (args, api) => api('POST', '/servers', { body: { role: 'rpc', ...args } }),
  },
  ...['start', 'stop', 'restart'].map((action) => ({
    name: `${action}_server`,
    title: { start: 'Container starten', stop: 'Container stoppen', restart: 'Container neu starten' }[action],
    description: {
      start: 'Startet einen gestoppten, bereits angelegten Container wieder.',
      stop: 'Stoppt einen Container. Er bleibt angelegt und lässt sich mit start_server wieder starten; der Speicher wird frei.',
      restart: 'Startet einen Container neu, z. B. nach einem Absturz oder um den Speicher zu leeren.',
    }[action],
    inputSchema: obj({ name }, ['name']),
    annotations: action === 'start' ? WRITE : DESTRUCTIVE,
    run: ({ name }, api) => api('POST', `/servers/${enc(name)}/${action}`),
  })),
  {
    name: 'delete_server',
    title: 'Container löschen',
    description: 'Stoppt und entfernt einen Container. Modelldateien und Profile bleiben erhalten.',
    inputSchema: obj({ name }, ['name']),
    annotations: DESTRUCTIVE,
    run: ({ name }, api) => api('DELETE', `/servers/${enc(name)}`),
  },
  {
    name: 'get_rpc_cache',
    title: 'RPC-Cache anzeigen',
    description: 'Größe des Tensor-Caches eines RPC-Workers.',
    inputSchema: obj({ name }, ['name']),
    annotations: READ,
    run: ({ name }, api) => api('GET', `/servers/${enc(name)}/cache`),
  },
  {
    name: 'clear_rpc_cache',
    title: 'RPC-Cache leeren',
    description: 'Leert den Tensor-Cache eines RPC-Workers.',
    inputSchema: obj({ name }, ['name']),
    annotations: DESTRUCTIVE,
    run: ({ name }, api) => api('DELETE', `/servers/${enc(name)}/cache`),
  },
  {
    name: 'save_server_as_profile',
    title: 'Server als Profil speichern',
    description: 'Legt aus einem laufenden llama-server ein Profil mit denselben Einstellungen an.',
    inputSchema: obj(
      {
        name,
        profileName: str('Name des Profils. Standard: der Container-Name.'),
        autostart: bool('Profil beim Booten automatisch starten. Standard: false.'),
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
    title: 'Profile auflisten',
    description: 'Gespeicherte llama-server-Konfigurationen, einschließlich Autostart-Markierung und API-Key.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/profiles'),
  },
  {
    name: 'create_profile',
    title: 'Profil anlegen',
    description: 'Speichert eine llama-server-Konfiguration unter einem Namen. Nicht angegebene Werte kommen aus den Einstellungen. Startet noch nichts — dafür launch_profile.',
    inputSchema: obj(
      {
        name: str('Profilname, zugleich der Container-Name beim Start.'),
        ...llamaSpec,
        ...profileEngine,
        autostart: bool('Beim Booten der Box automatisch starten. Standard: false.'),
      },
      ['name', 'modelPath', 'port'],
    ),
    annotations: WRITE,
    run: async (args, api) => api('POST', '/profiles', { body: await withProfileDefaults(api, args) }),
  },
  {
    name: 'update_profile',
    title: 'Profil ändern',
    description: 'Ändert einzelne Felder eines Profils; alle anderen bleiben. Ein laufender Container übernimmt die Änderung erst mit launch_profile und replace=true.',
    inputSchema: obj(
      {
        profile: str('ID oder Name des Profils.'),
        name: str('Neuer Profilname.'),
        ...llamaSpec,
        ...profileEngine,
        autostart: bool('Beim Booten automatisch starten.'),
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
    title: 'Profil löschen',
    description: 'Löscht ein Profil. Ein laufender Container dazu bleibt unberührt.',
    inputSchema: obj({ profile: str('ID oder Name des Profils.') }, ['profile']),
    annotations: DESTRUCTIVE,
    async run({ profile: ref }, api) {
      const { id } = await findProfile(api, ref)
      return api('DELETE', `/profiles/${enc(id)}`)
    },
  },
  {
    name: 'launch_profile',
    title: 'Profil starten',
    description: 'Startet den llama-server eines Profils. Mit replace=true wird ein vorhandener Container gleichen Namens ersetzt (nötig nach update_profile).',
    inputSchema: obj({ profile: str('ID oder Name des Profils.'), replace }, ['profile']),
    annotations: WRITE,
    async run({ profile: ref, replace = false }, api) {
      const { id } = await findProfile(api, ref)
      return api('POST', `/profiles/${enc(id)}/launch`, { body: { replace } })
    },
  },
  {
    name: 'run_autostart',
    title: 'Autostart ausführen',
    description: 'Startet sofort alle Profile mit Autostart, die gerade nicht laufen — dasselbe, was beim Booten passiert.',
    inputSchema: obj(),
    annotations: WRITE,
    run: (_args, api) => api('POST', '/profiles/reconcile'),
  },

  /* --------------------------------- models --------------------------------- */
  {
    name: 'list_models',
    title: 'GGUF-Modelle auflisten',
    description:
      'Alle GGUF-Modelle im Modellverzeichnis, nach Quantisierung gruppiert, dazu Vision-Projektoren und freier Plattenplatz. "key" dient zum Löschen, die Dateipfade (rel) zum Starten.',
    inputSchema: obj({ refresh: bool('Verzeichnis neu einlesen statt den Cache zu nutzen.') }),
    annotations: READ,
    run: ({ refresh }, api) => (refresh ? api('POST', '/models/refresh') : api('GET', '/models')),
  },
  {
    name: 'list_loom_packages',
    title: 'Loom-Pakete auflisten',
    description:
      'Die Loom-Pakete im Modellverzeichnis (installiert mit loom-fetch): Pfad (für create_loom_server), Modell-ID, Presets und Größe der Gewichte.',
    inputSchema: obj({}),
    annotations: READ,
    run: (_args, api) => api('GET', '/models/loom'),
  },
  {
    name: 'search_loom_catalog',
    title: 'Loom-Pakete suchen',
    description:
      'Sucht installierbare Loom-Pakete (von loom-fun auf Hugging Face, für den Strix Halo), nach Downloads sortiert. Details mit get_loom_package_info, installieren mit fetch_loom_package.',
    inputSchema: obj({ q: str('Suchbegriff, z. B. "qwen4". Leer: alle.') }),
    annotations: ONLINE_READ,
    run: ({ q }, api) => api('GET', '/models/loom/catalog', { query: q ? { q } : {} }),
  },
  {
    name: 'get_loom_package_info',
    title: 'Loom-Paket ansehen',
    description: 'Presets (mit Kontextgröße), Modell, Basis-GGUF und die gemessenen Strix-Halo-Werte eines Loom-Pakets, bevor man es holt.',
    inputSchema: obj({ repo: str('Repository, z. B. "loom-fun/Qwen-Qwen4-35B-A3B-loom".') }, ['repo']),
    annotations: ONLINE_READ,
    run: ({ repo }, api) => api('GET', '/models/loom/info', { query: { repo } }),
  },
  {
    name: 'fetch_loom_package',
    title: 'Loom-Paket holen',
    description:
      'Installiert ein Loom-Paket als Job unter loom/<name> im Modellverzeichnis. Die großen GGUF-Dateien lädt hf download in den normalen Modellbaum (schon vorhandene werden wiederverwendet), loom-fetch bindet sie per Hardlink ein. Fortschritt mit get_job; danach create_loom_server.',
    inputSchema: obj(
      {
        repo: str('Repository von loom-fun, z. B. "loom-fun/Qwen-Qwen4-35B-A3B-loom".'),
        preset: str('Preset, nötig wenn das Paket mehrere hat (get_loom_package_info).'),
        name: str('Verzeichnisname unter loom/. Standard: der Repository-Name ohne "-loom".'),
      },
      ['repo'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/models/loom/fetch', { body: args }),
  },
  {
    name: 'check_loom_conversion',
    title: 'Eigene GGUF für Loom prüfen',
    description:
      'Prüft, ob eine GGUF aus dem Modellverzeichnis (z. B. ein abliteriertes oder feinjustiertes Modell) mit einem Loom-Paket als Vorlage läuft: "copy" = gleiches Tensor-Layout, verlustfrei; "requantize" = andere Typen, wird neu quantisiert (braucht eine genaue Quelle wie Q8_0); "incompatible" = andere Architektur. Liest nur Header.',
    inputSchema: obj(
      {
        repo: str('Vorlage: Loom-Paket von loom-fun für dasselbe Basismodell.'),
        preset: str('Preset der Vorlage, nötig bei mehreren.'),
        source: str('Erste GGUF-Datei der Quelle relativ zum Modellverzeichnis (list_models, Feld "primary").'),
      },
      ['repo', 'source'],
    ),
    annotations: ONLINE_READ,
    run: (args, api) => api('POST', '/models/loom/convert/check', { body: args }),
  },
  {
    name: 'convert_to_loom_package',
    title: 'Eigene GGUF als Loom-Paket',
    description:
      'Baut als Job ein Loom-Paket aus einer eigenen GGUF mit einem loom-fun-Paket als Vorlage (erst check_loom_conversion). Die Qualität wird per KL-Divergenz gegen die Quelle geprüft; dafür muss das Modell in den freien Speicher passen (laufende Server vorher stoppen). Danach create_loom_server.',
    inputSchema: obj(
      {
        repo: str('Vorlage: Loom-Paket von loom-fun.'),
        preset: str('Preset der Vorlage, nötig bei mehreren.'),
        source: str('Erste GGUF-Datei der Quelle relativ zum Modellverzeichnis.'),
        name: str('Verzeichnisname unter loom/.'),
        verify: bool('Qualitätsprüfung per KL-Divergenz (Standard: true).'),
      },
      ['repo', 'source', 'name'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/models/loom/convert', { body: args }),
  },
  {
    name: 'delete_loom_package',
    title: 'Loom-Paket löschen',
    description:
      'Löscht ein installiertes Loom-Paket (Pfad aus list_loom_packages). Abgelehnt, solange ein Loom-Server es benutzt. GGUF-Dateien, die das Paket mit dem Modellbaum teilt, bleiben dort.',
    inputSchema: obj({ path: str('Paketpfad, z. B. "loom/Qwen-Qwen4-35B-A3B".') }, ['path']),
    annotations: DESTRUCTIVE,
    run: ({ path }, api) => api('DELETE', '/models/loom', { query: { path } }),
  },
  {
    name: 'delete_model',
    title: 'Modell löschen',
    description:
      'Löscht ein Modell (alle Shards) bzw. einen Projektor von der Platte. Wird es von einem Server benutzt, schlägt das fehl — außer mit force=true, dann werden diese Server vorher gestoppt.',
    inputSchema: obj(
      {
        key: str('Der "key" einer Gruppe aus list_models oder der Pfad eines Projektors.'),
        force: bool('Server, die das Modell benutzen, vorher stoppen.'),
      },
      ['key'],
    ),
    annotations: DESTRUCTIVE,
    run: ({ key, force = false }, api) => api('DELETE', '/models', { query: { key, force: force || undefined } }),
  },
  {
    name: 'estimate_vram',
    title: 'Speicherbedarf schätzen',
    description:
      'Schätzt den GPU-Speicherbedarf eines Modells für eine oder mehrere Kontextgrößen. Die Box hat bis zu 124 GiB gemeinsamen Speicher.',
    inputSchema: obj(
      {
        path: str('GGUF relativ zum Modellverzeichnis: "primary" aus list_models.'),
        contexts: {
          type: 'array',
          items: { type: 'integer', minimum: 1 },
          description: 'Kontextgrößen, z. B. [32768, 65536, 131072].',
        },
        overhead: { type: 'number', minimum: 0, maximum: 64, description: 'Zuschlag in GiB, Standard 2.' },
      },
      ['path'],
    ),
    annotations: READ,
    run: ({ path, contexts, overhead }, api) =>
      api('GET', '/models/estimate', { query: { path, contexts: contexts?.join(','), overhead } }),
  },
  {
    name: 'search_huggingface',
    title: 'Hugging Face durchsuchen',
    description: 'Sucht GGUF-Repositories auf Hugging Face.',
    inputSchema: obj(
      {
        query: str('Suchbegriff, z. B. "Qwen3 GGUF".'),
        limit: int('Höchstzahl Treffer, Standard 30.', { minimum: 1, maximum: 50 }),
      },
      ['query'],
    ),
    annotations: ONLINE_READ,
    run: ({ query, limit }, api) => api('GET', '/models/hf/search', { query: { q: query, limit } }),
  },
  {
    name: 'list_huggingface_files',
    title: 'Dateien eines HF-Repos',
    description: 'Listet die GGUF-Dateien eines Hugging-Face-Repositories, gruppiert nach Quantisierung, mit Größen.',
    inputSchema: obj(
      {
        repo: str('Repository, z. B. "unsloth/Qwen3-30B-A3B-GGUF".'),
        revision: str('Branch oder Commit, Standard "main".'),
      },
      ['repo'],
    ),
    annotations: ONLINE_READ,
    run: ({ repo, revision }, api) => api('GET', '/models/hf/files', { query: { repo, revision } }),
  },
  {
    name: 'download_model',
    title: 'Modell herunterladen',
    description:
      'Startet einen Download von Hugging Face als Hintergrund-Job. Bei mehrteiligen Modellen alle Shards angeben. Fortschritt mit get_job/wait_for_job verfolgen.',
    inputSchema: obj(
      {
        repo: str('Repository, z. B. "unsloth/Qwen3-30B-A3B-GGUF".'),
        include: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 500,
          description: 'Exakte Dateipfade ("path") aus list_huggingface_files — keine Muster.',
        },
        revision: str('Branch oder Commit, Standard "main".'),
        targetSubdir: str('Unterverzeichnis im Modellverzeichnis. Standard: aus dem Repo-Namen abgeleitet.'),
      },
      ['repo', 'include'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/models/downloads', { body: args }),
  },
  {
    name: 'resume_download',
    title: 'Download fortsetzen',
    description: 'Setzt einen abgebrochenen, fehlgeschlagenen oder unterbrochenen Modell-Download fort. Bereits geladene Teile bleiben erhalten.',
    inputSchema: obj({ jobId: str('ID des alten Download-Jobs.') }, ['jobId']),
    annotations: ONLINE_WRITE,
    run: ({ jobId }, api) => api('POST', `/models/downloads/${enc(jobId)}/resume`),
  },

  /* -------------------------------- Media API -------------------------------- */
  {
    name: 'get_media_api',
    title: 'Media API: Status',
    description:
      'Die Media API (Bild- und Videogenerierung: Qwen-Image-2512, Qwen-Image-Edit-2511, MiniMax-H3) auf einen Blick: Einstellungen, Container, Gesundheit, geladenes Modell, letzte Aufträge und Drift. Schlüssel erscheinen nur als Fingerabdruck; ändern lassen sie sich nur im Browser.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/media'),
  },
  {
    name: 'configure_media_api',
    title: 'Media API einstellen',
    description:
      'Ändert einzelne, auch fortgeschrittene Einstellungen der Media API; nicht genannte bleiben. Ein laufender Container übernimmt sie erst, nachdem er ausdrücklich mit delete_server entfernt und mit create_media_api neu angelegt wurde.',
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
    title: 'Media API starten',
    description:
      'Legt genau einen Media-API-Container an und startet ihn — dasselbe wie „Media API starten“ auf der Server-Seite: ohne Capabilities, Modelle schreibgeschützt, Schlüssel als Dateien. Nicht angegebene Werte kommen aus den gespeicherten Einstellungen; die angegebenen werden erst gespeichert, wenn der Container nachweislich läuft. Fehlende Schlüssel werden erzeugt, aber nie ausgegeben. Ein vorhandener Media-Container wird niemals direkt ersetzt: zuerst ausdrücklich delete_server aufrufen. Danach gelten start_server, stop_server, restart_server, delete_server, get_server_logs und get_server_health mit dem Container-Namen.',
    inputSchema: obj({
      name: str('Container-Name. Ohne Angabe: der gespeicherte, Standard "media-api".'),
      port: port(`Host-Port. Ohne Angabe: der gespeicherte, Standard ${MEDIA_PORT}.`),
      bindAddress: str(
        'IPv4-Adresse, auf der der Port veröffentlicht wird: "127.0.0.1" nur diese Box (Standard), "0.0.0.0" im Netzwerk erreichbar.',
      ),
    }),
    annotations: WRITE,
    run: (args, api) => api('POST', '/servers', { body: { ...args, role: 'media', replace: false } }),
  },
  {
    name: 'list_media_models',
    title: 'Media-API-Modelle',
    description:
      'Die kuratierten Modelle der Media API (Qwen-Image-2512, Qwen-Image-Edit-2511, MiniMax-H3) mit ihren Profilen — Aufgaben, geschätzter Speicherbedarf, Status —, welche vollständig auf der Platte liegen (auch je Aufgabe) und welche Dateien fehlen. Nicht unterstützte Profile nennen ihren Grund.',
    inputSchema: obj({ refresh: bool('Neu einlesen statt den kurzen Cache zu nutzen.') }),
    annotations: READ,
    run: ({ refresh }, api) => (refresh ? api('POST', '/media/models/refresh') : api('GET', '/media/models')),
  },
  {
    name: 'fetch_media_models',
    title: 'Media-API-Modelle laden',
    description:
      'Lädt die fehlenden Dateien eines Profils von den gepinnten Hugging-Face-Revisionen, als Hintergrund-Job in einem Wegwerf-Container; der Dienst behält seinen schreibgeschützten Mount und sieht die Dateien ohne Neustart. Ein Download zur Zeit. Fortschritt mit get_job/wait_for_job. Achtung, groß: Qwen-Profile um 40 GB, MiniMax-H3 deutlich mehr.',
    inputSchema: obj(
      {
        model: str('Modell-ID aus list_media_models, z. B. "qwen-image-2512".'),
        profile: str('Profil-ID. Ohne Angabe: das Standardprofil des Modells.'),
        task: str('Nur die Dateien für diese Aufgabe, z. B. "text-to-video" (spart bei MiniMax-H3 die Referenz-Partition).'),
      },
      ['model'],
    ),
    annotations: ONLINE_WRITE,
    run: (args, api) => api('POST', '/media/fetch', { body: args }),
  },
  {
    name: 'remove_media_model',
    title: 'Media-API-Modell löschen',
    description:
      'Löscht die Dateien eines Profils aus dem Modellverzeichnis der Media API — nur, was die Registry des Images diesem Profil zuordnet, samt Download-Resten. Dateien, die ein anderes vollständig vorhandenes Profil nutzt (gemeinsame Basis, VAE, Text-Encoder), bleiben. Abgelehnt, solange ein Download läuft oder der laufende Dienst einen offenen Auftrag mit dem Modell hat bzw. sich nicht fragen lässt. Mit dryRun=true nur zeigen, was gelöscht und was behalten würde.',
    inputSchema: obj(
      {
        model: str('Modell-ID aus list_media_models, z. B. "qwen-image-2512".'),
        profile: str('Profil-ID, z. B. "bf16".'),
        dryRun: bool('Nur den Plan zeigen, nichts löschen.'),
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
    title: 'Media-API-Download fortsetzen',
    description: 'Setzt einen abgebrochenen, fehlgeschlagenen oder unterbrochenen Media-API-Download fort; Vorhandenes bleibt.',
    inputSchema: obj({ jobId: str('ID des alten Download-Jobs.') }, ['jobId']),
    annotations: ONLINE_WRITE,
    run: ({ jobId }, api) => api('POST', `/media/fetch/${enc(jobId)}/resume`),
  },

  /* --------------------------------- images --------------------------------- */
  {
    name: 'list_images',
    title: 'Images auflisten',
    description: 'Verfügbare Container-Images (llama-server-Backends wie vulkan-radv, rocm-10.0 und die Media API): lokal vorhanden oder nicht, Update verfügbar, erkannte Argumente.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/images'),
  },
  {
    name: 'pull_image',
    title: 'Image laden',
    description: 'Lädt ein Image bzw. dessen neueste Version als Hintergrund-Job. Laufende Container benutzen das neue Image erst nach replace.',
    inputSchema: obj({ ref: image('Image-Referenz aus list_images.') }, ['ref']),
    annotations: ONLINE_WRITE,
    run: ({ ref }, api) => api('POST', '/images/pull', { body: { ref } }),
  },
  {
    name: 'check_image_updates',
    title: 'Image-Updates prüfen',
    description: 'Fragt die Registry sofort nach neuen Builds aller Images.',
    inputSchema: obj(),
    annotations: ONLINE_READ,
    run: (_args, api) => api('POST', '/images/check-updates'),
  },
  {
    name: 'redetect_image_args',
    title: 'Image-Argumente neu erkennen',
    description: 'Ermittelt neu, wie das llama-server eines Images Flash Attention und no-mmap schreibt. Nur nötig, wenn Server mit einem Argumentfehler abbrechen.',
    inputSchema: obj({ ref: image('Image-Referenz.') }, ['ref']),
    annotations: WRITE,
    run: ({ ref }, api) => api('POST', '/images/redetect', { query: { ref } }),
  },
  {
    name: 'delete_image',
    title: 'Image löschen',
    description: 'Entfernt ein lokales Image. Schlägt fehl, solange ein Container es benutzt.',
    inputSchema: obj({ ref: image('Image-Referenz.') }, ['ref']),
    annotations: DESTRUCTIVE,
    run: ({ ref }, api) => api('DELETE', '/images', { query: { ref } }),
  },

  /* ---------------------------------- jobs ---------------------------------- */
  {
    name: 'list_jobs',
    title: 'Jobs auflisten',
    description: 'Hintergrund-Jobs: Downloads, Image-Pulls, Argumenterkennung, App-Updates. Neueste zuerst.',
    inputSchema: obj({
      type: str('Nur Jobs dieses Typs.', { enum: [...JOB_TYPE] }),
      status: str('Nur Jobs mit diesem Status.', { enum: [...JOB_STATUS] }),
    }),
    annotations: READ,
    run: ({ type, status }, api) => api('GET', '/jobs', { query: { type, status } }),
  },
  {
    name: 'get_job',
    title: 'Job-Details',
    description: 'Status, Fortschritt und die letzten Log-Zeilen eines Jobs.',
    inputSchema: obj(
      {
        id: str('Job-ID.'),
        logTail: int('Anzahl Log-Zeilen, Standard 50.', { minimum: 0, maximum: 2000 }),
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
    title: 'Auf Job warten',
    description:
      'Wartet, bis ein Job fertig ist, höchstens timeoutSeconds lang, und gibt dann seinen Stand zurück. Bei langen Downloads mehrfach aufrufen.',
    inputSchema: obj(
      {
        id: str('Job-ID.'),
        // Clients abort a tool call after about 60 s by default.
        timeoutSeconds: int('Höchstens so lange warten, Standard 45.', { minimum: 1, maximum: 55 }),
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
    title: 'Job abbrechen',
    description: 'Bricht einen laufenden oder wartenden Job ab bzw. entfernt einen fertigen aus der Liste.',
    inputSchema: obj({ id: str('Job-ID.') }, ['id']),
    annotations: DESTRUCTIVE,
    run: ({ id }, api) => api('DELETE', `/jobs/${enc(id)}`),
  },

  /* --------------------------------- network --------------------------------- */
  {
    name: 'get_network',
    title: 'Netzwerk und Firewall',
    description: `Netzwerkschnittstellen, firewalld-Status und welche Ports die verwalteten Dienste brauchen — offen, nur für bestimmte Netze freigegeben oder zu. Neben dem Webinterface und jedem verwalteten Container stehen die Standardports ${standardPorts} immer auf der Liste.`,
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/network'),
  },
  {
    name: 'open_firewall_port',
    title: 'Port öffnen',
    description: `Öffnet einen Port in firewalld für alle — nur Ports verwalteter Dienste (get_network), darunter ${standardPorts}. Für RPC-Worker (ohne Authentifizierung) und die Media API (nur HTTP) lieber add_firewall_rule mit einem Quellnetz.`,
    inputSchema: obj(
      { port: port('Port.'), protocol: str('Standard tcp.', { enum: ['tcp', 'udp'] }) },
      ['port'],
    ),
    annotations: WRITE,
    run: ({ port, protocol }, api) => api('POST', '/network/firewall/ports', { body: { port, protocol } }),
  },
  {
    name: 'close_firewall_port',
    title: 'Port schließen',
    description: 'Schließt einen Port in firewalld. Nur für Ports, die zu einem verwalteten Dienst gehören.',
    inputSchema: obj(
      { port: port('Port.'), protocol: str('Standard tcp.', { enum: ['tcp', 'udp'] }) },
      ['port'],
    ),
    annotations: DESTRUCTIVE,
    run: ({ port, protocol }, api) =>
      api('DELETE', '/network/firewall/ports', { query: { port, protocol } }),
  },
  {
    name: 'add_firewall_rule',
    title: 'Port für ein Netz freigeben',
    description: `Gibt einen Port eines verwalteten Dienstes nur für ein Quellnetz frei (firewalld rich rule), z. B. den RPC-Port für das Cluster-Netz oder ${MEDIA_PORT} für die Clients der Media API.`,
    inputSchema: obj(
      {
        port: port('Port.'),
        protocol: str('Standard tcp.', { enum: ['tcp', 'udp'] }),
        source: str('Quelladresse oder Netz in CIDR-Schreibweise, z. B. "10.0.0.0/24".'),
      },
      ['port', 'source'],
    ),
    annotations: WRITE,
    run: (args, api) => api('POST', '/network/firewall/rules', { body: args }),
  },
  {
    name: 'remove_firewall_rule',
    title: 'Netzfreigabe entfernen',
    description: 'Entfernt eine rich rule. Den genauen Text liefert get_network unter ports[].sources[].raw.',
    inputSchema: obj({ rule: str('Die Regel im Wortlaut von firewalld.') }, ['rule']),
    annotations: DESTRUCTIVE,
    run: ({ rule }, api) => api('DELETE', '/network/firewall/rules', { query: { rule } }),
  },

  /* -------------------------------- settings -------------------------------- */
  {
    name: 'get_settings',
    title: 'Einstellungen lesen',
    description: 'Verzeichnisse, Standardwerte für neue Server, Download- und Image-Optionen. Der HF-Token wird nie ausgegeben, nur ob er gesetzt ist.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/settings'),
  },
  {
    name: 'update_settings',
    title: 'Einstellungen ändern',
    description: 'Ändert einzelne Einstellungen; nicht genannte bleiben. bindAddress und port wirken erst nach restart_webui.',
    inputSchema: obj({
      modelsDir: str('Absoluter Pfad des GGUF-Modellverzeichnisses.'),
      mediaModelsDir: str('Absoluter Pfad des Modellbaums der Media API (Standard ~/media-api-models).'),
      bindAddress: str('Adresse, auf der das Webinterface lauscht.'),
      port: port('Port des Webinterface.'),
      defaultImage: image('Standard-Image für neue Server.'),
      defaultCtxSize: int('Standard-Kontextgröße.', { minimum: 256, maximum: 4_000_000 }),
      defaultGpuLayers: int('Standard-GPU-Layer.', { minimum: 0, maximum: 9999 }),
      defaultThreads: int('Standard-Threads.', { minimum: 1, maximum: 512 }),
      maxConcurrentDownloads: int('Parallele Downloads.', { minimum: 1, maximum: 3 }),
      allowCustomImages: bool('Beliebige Image-Referenzen erlauben. Vollständiges Vertrauen: Media-Images bestimmen mit ihrem Code und ihren Registry-Profilen auch Prüfungen und Downloadquellen; Container bekommen zudem /dev/kfd.'),
      imageCheckIntervalHours: int('Abstand der automatischen Image-Prüfung.', { minimum: 1, maximum: 168 }),
      useHfTransfer: bool('hf_transfer für Downloads verwenden.'),
      disableXet: bool('Xet abschalten, einfaches HTTPS erzwingen (hilft, wenn Downloads bei 0 % hängen).'),
      hfToken: str('Hugging-Face-Token für gated Repositories. Wird gespeichert, aber nie wieder ausgegeben.'),
    }),
    annotations: WRITE,
    run: (patch, api) => api('PUT', '/settings', { body: patch }),
  },
  {
    name: 'clear_hf_token',
    title: 'HF-Token entfernen',
    description: 'Entfernt den gespeicherten Hugging-Face-Token.',
    inputSchema: obj(),
    annotations: DESTRUCTIVE,
    run: (_args, api) => api('DELETE', '/settings/hf-token'),
  },

  /* --------------------------------- updates --------------------------------- */
  {
    name: 'get_app_update_status',
    title: 'App-Update-Status',
    description: 'Ob für diese Anwendung (das Git-Repository) ein Update bereitliegt, und das Log des letzten Updates.',
    inputSchema: obj(),
    annotations: READ,
    run: (_args, api) => api('GET', '/updates/app'),
  },
  {
    name: 'check_app_update',
    title: 'Nach App-Update suchen',
    description: 'Holt den neuesten Stand vom Git-Remote und vergleicht.',
    inputSchema: obj(),
    annotations: ONLINE_READ,
    run: (_args, api) => api('POST', '/updates/app/check'),
  },
  {
    name: 'apply_app_update',
    title: 'App-Update einspielen',
    description: 'Spielt das Update als Job ein und startet den Dienst danach neu. Laufende Container bleiben unberührt; die MCP-Verbindung ist kurz weg.',
    inputSchema: obj(),
    annotations: { ...DESTRUCTIVE, openWorldHint: true },
    run: (_args, api) => api('POST', '/updates/app/apply'),
  },
]

export const instructions = `Steuert eine AMD-Strix-Halo-Box (Ryzen AI Max, bis 124 GiB gemeinsamer Speicher für CPU und GPU): llama-server-Container für GGUF-Modelle, RPC-Worker für verteilte Inferenz, die Media API für Bild- und Videogenerierung, die Modellverzeichnisse, Images, Firewall und Einstellungen.

Vorgehen:
- Mit get_overview beginnen.
- Modell starten: list_models → estimate_vram für die gewünschte Kontextgröße → create_llama_server (oder launch_profile) → get_server_health, bis das Modell geladen ist; bei Problemen get_server_logs.
- Modell besorgen: search_huggingface → list_huggingface_files → download_model → wait_for_job.
- Media API: get_media_api → list_media_models → fetch_media_models → wait_for_job → create_media_api. Nach configure_media_api einen vorhandenen Container ausdrücklich mit delete_server entfernen und dann neu anlegen; direktes Ersetzen ist absichtlich gesperrt. Modelle werden nur auf ausdrücklichen Aufruf geladen, und nur die kuratierten. Platz schafft remove_media_model (erst mit dryRun=true ansehen, was es löscht). Den API-Schlüssel der Media API bekommt ein Agent nie zu sehen; generieren lässt sich über ihre eigene API mit dem Schlüssel des Besitzers.
- Downloads, Image-Pulls und Updates laufen als Jobs im Hintergrund; der Aufruf kehrt sofort mit der Job-ID zurück.
- Flash Attention und no-mmap setzt die Box selbst; extraArgs normalerweise leer lassen.
- Fehlermeldungen kommen auf Deutsch und nennen meist den Ausweg (z. B. welcher Server ein Modell benutzt).`
