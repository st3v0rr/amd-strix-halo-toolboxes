/**
 * The media API's rules, shared by the server (which enforces them) and the web
 * client (which checks while typing and builds the playground link).
 *
 * Free of Node built-ins and browser globals, like everything under shared/.
 * The key rules mirror toolboxes_media_api/src/media_api/config.py: a key the
 * webui accepts must be one the service accepts, or the container would exit 2
 * on start — and with `--restart unless-stopped`, keep doing so.
 */

/** Same list as PLACEHOLDER_KEYS in config.py: copied examples, not keys. */
export const MEDIA_PLACEHOLDER_KEYS = Object.freeze([
  'replace-with-a-long-random-key',
  'replace-with-a-different-long-random-secret',
  'changeme',
  'change-me',
  'example-key',
  'secret',
  'password',
])

/**
 * The models this project curates for the media API, as the image's registry
 * names them (toolboxes_media_api/src/media_api/data/models.yaml). The models
 * page and the fetch route offer these and nothing else, whatever an image
 * reports — with custom images allowed, that could be anything.
 */
export const MEDIA_MODEL_IDS = Object.freeze([
  'qwen-image-2512',
  'qwen-image-edit-2511',
  'qwen-image-2.1',
  'minimax-h3',
  'whisper-large-v3-turbo',
  'qwen3-asr-1.7b',
  'nemotron-3-diarization',
])

/** Only the curated entries of an inventory's model list, in its order. */
export function curatedMediaModels(models) {
  return (models ?? []).filter((m) => MEDIA_MODEL_IDS.includes(m?.id))
}

export const MEDIA_MIN_KEY_LENGTH = 16
export const MEDIA_MIN_SESSION_SECRET_LENGTH = 32
/** Longer than anyone types, short enough that a pasted file cannot sneak in. */
export const MEDIA_MAX_SECRET_LENGTH = 512

/**
 * Service limits the web interface can set. Each maps onto one MEDIA_* variable;
 * a limit left empty is not passed at all, so the service's own default applies
 * rather than a copy of it that could fall behind.
 */
export const MEDIA_LIMITS = Object.freeze([
  {
    key: 'maxQueuedJobs',
    env: 'MEDIA_MAX_QUEUED_JOBS',
    label: 'Queued jobs',
    min: 1,
    max: 10_000,
    int: true,
  },
  {
    key: 'maxUploadBytes',
    env: 'MEDIA_MAX_UPLOAD_BYTES',
    label: 'Upload size (bytes)',
    min: 1024,
    max: 512 * 1024 * 1024,
    int: true,
  },
  {
    key: 'maxAudioUploadBytes',
    env: 'MEDIA_MAX_AUDIO_UPLOAD_BYTES',
    label: 'Audio upload size (bytes)',
    min: 1024,
    max: 8 * 1024 * 1024 * 1024,
    int: true,
  },
  {
    key: 'maxAudioSeconds',
    env: 'MEDIA_MAX_AUDIO_SECONDS',
    label: 'Audio length (s)',
    min: 1,
    max: 24 * 3600,
    int: true,
  },
  {
    key: 'maxPromptChars',
    env: 'MEDIA_MAX_PROMPT_CHARS',
    label: 'Prompt length (characters)',
    min: 1,
    max: 100_000,
    int: true,
  },
  { key: 'maxWidth', env: 'MEDIA_MAX_WIDTH', label: 'Width (px)', min: 64, max: 8192, int: true },
  { key: 'maxHeight', env: 'MEDIA_MAX_HEIGHT', label: 'Height (px)', min: 64, max: 8192, int: true },
  { key: 'maxFrames', env: 'MEDIA_MAX_FRAMES', label: 'Video frames', min: 1, max: 2000, int: true },
  { key: 'maxSteps', env: 'MEDIA_MAX_STEPS', label: 'Steps', min: 1, max: 1000, int: true },
  {
    key: 'resultTtlHours',
    env: 'MEDIA_RESULT_TTL_HOURS',
    label: 'Keep results (h)',
    min: 0.01,
    max: 24 * 365,
    int: false,
  },
  {
    key: 'maxRetainedJobs',
    env: 'MEDIA_MAX_RETAINED_JOBS',
    label: 'Retained jobs',
    min: 1,
    max: 1_000_000,
    int: true,
  },
])

export const MEDIA_MEMORY_CHECKS = Object.freeze(['strict', 'warn', 'off'])
export const MEDIA_LOG_LEVELS = Object.freeze(['critical', 'error', 'warning', 'info', 'debug'])
export const MEDIA_BACKENDS = Object.freeze(['real', 'mock'])

/**
 * Why a key would be refused, or null when it is fine.
 * @param {string} value
 */
export function checkMediaApiKey(value) {
  const key = String(value ?? '')
  if (!key) return 'The API key is empty.'
  if (/\s/.test(key)) return 'The API key must not contain spaces or line breaks.'
  if (MEDIA_PLACEHOLDER_KEYS.includes(key.toLowerCase())) {
    return 'That is the placeholder from the example configuration, not an API key.'
  }
  if (key.length < MEDIA_MIN_KEY_LENGTH) return `At least ${MEDIA_MIN_KEY_LENGTH} characters.`
  if (key.length > MEDIA_MAX_SECRET_LENGTH) return `At most ${MEDIA_MAX_SECRET_LENGTH} characters.`
  return null
}

/**
 * The same for the session secret, which the service also requires to differ
 * from the key.
 */
export function checkMediaSessionSecret(value, apiKey) {
  const secret = String(value ?? '')
  if (MEDIA_PLACEHOLDER_KEYS.includes(secret.toLowerCase())) {
    return 'That is the placeholder from the example configuration.'
  }
  if (secret.length < MEDIA_MIN_SESSION_SECRET_LENGTH) {
    return `At least ${MEDIA_MIN_SESSION_SECRET_LENGTH} characters.`
  }
  if (secret === apiKey) return 'The session secret must differ from the API key.'
  return null
}

/** A dotted-quad IPv4 address without leading zeros, 0.0.0.0 included. */
export function isIpv4(value) {
  const parts = String(value ?? '').split('.')
  return (
    parts.length === 4 &&
    parts.every((p) => /^\d{1,3}$/.test(p) && !(p.length > 1 && p.startsWith('0')) && Number(p) <= 255)
  )
}

export function isLoopbackAddress(value) {
  const v = String(value ?? '').toLowerCase()
  return v === 'localhost' || v === '::1' || v === '[::1]' || /^127\./.test(v)
}

/**
 * A CORS origin as the service accepts it: http(s), a host, maybe a port —
 * nothing else. Returns the normalized origin, or null.
 */
export function parseOrigin(value) {
  const text = String(value ?? '').trim()
  if (!/^https?:\/\/[^/\s]+\/?$/i.test(text)) return null
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null
  return url.origin
}

/**
 * The base URL of a reverse proxy in front of the service, as entered in the
 * settings: http(s), no credentials, no query. Returns it without a trailing
 * slash, or null.
 */
export function parsePublicUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return null
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  if (url.username || url.password || url.search || url.hash) return null
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * Where the browser finds the playground, from the service's own settings —
 * never from anything a request carries — or why it cannot.
 *
 * The key never goes into the link: the playground has its own login form, and
 * a key in a URL ends up in browser history and proxy logs.
 *
 * @param {{publicUrl?: string, bindAddress?: string, port?: number}} config
 * @param {string} pageHostname the host the web interface itself was opened on
 * @returns {{url: string|null, remote: boolean, note: string|null}}
 */
export function mediaPlaygroundLink(config, pageHostname) {
  const port = Number(config?.port)
  const publicUrl = parsePublicUrl(config?.publicUrl)
  if (publicUrl) return { url: `${publicUrl}/ui/`, remote: true, note: null }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { url: null, remote: false, note: null }

  const bind = String(config?.bindAddress ?? '')
  const hostname = String(pageHostname ?? '')
  const bracket = (h) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h)

  if (isLoopbackAddress(bind)) {
    if (isLoopbackAddress(hostname)) {
      return { url: `http://127.0.0.1:${port}/ui/`, remote: false, note: null }
    }
    return {
      url: null,
      remote: false,
      note:
        `The service is bound to ${bind} only and cannot be reached from this browser. ` +
        `Through an SSH tunnel (ssh -L ${port}:127.0.0.1:${port} <box>) the interface opens ` +
        `at http://127.0.0.1:${port}/ui/ — or put a TLS reverse proxy in front and enter its ` +
        'address as the public URL.',
    }
  }

  const host = bind === '0.0.0.0' || bind === '' ? hostname : bind
  if (!host) return { url: null, remote: false, note: null }
  return {
    url: `http://${bracket(host)}:${port}/ui/`,
    remote: !isLoopbackAddress(host),
    note: isLoopbackAddress(host)
      ? null
      : 'Unencrypted HTTP: API key and sign-in travel over the network in plain text.',
  }
}

/**
 * How one profile of the inventory reads in the UI.
 *
 * @param {{status: string, available?: boolean, tasks_available?: Record<string, boolean>}} profile
 * @returns {{key: 'unsupported'|'ready'|'partial'|'missing', label: string, badge: string}}
 */
export function mediaProfileState(profile) {
  if (profile?.status === 'unsupported') {
    return { key: 'unsupported', label: 'Not supported', badge: '' }
  }
  if (profile?.available) return { key: 'ready', label: 'Ready', badge: 'badge-ok' }
  const tasks = Object.values(profile?.tasks_available ?? {})
  if (tasks.some(Boolean)) return { key: 'partial', label: 'Partial', badge: 'badge-info' }
  return { key: 'missing', label: 'Missing', badge: 'badge-warn' }
}

/**
 * What is worth a warning about a configuration that is nonetheless valid.
 * Refusals are the server's business; these are the trade-offs it lets through.
 *
 * @param {object} config a media config
 * @returns {{level: 'warn'|'danger', text: string}[]}
 */
export function mediaConfigWarnings(config) {
  const out = []
  if (/^https:/i.test(config.publicUrl ?? '') && !config.cookieSecure) {
    out.push({
      level: 'warn',
      text: 'Behind an HTTPS proxy, the session cookie should be sent over HTTPS only (cookieSecure in media-api.json).',
    })
  }
  if (config.allowDownloads) {
    out.push({
      level: 'warn',
      text:
        'The service downloads missing models itself on the first job and needs a ' +
        'writable models mount for that. The Media API advises against it — use “Download” on this page instead.',
    })
  } else if (config.modelsReadOnly === false) {
    out.push({
      level: 'warn',
      text: 'The models mount is writable although the service may not download anything.',
    })
  }
  if (config.backend === 'real' && config.memoryCheck === 'off') {
    out.push({
      level: 'warn',
      text: 'Without a memory check, a large model next to llama-server can drive the box into swapping.',
    })
  }
  if (config.backend === 'mock') {
    out.push({
      level: 'warn',
      text: 'Mock backend: no GPU, no models — the results are test images.',
    })
  }
  return out
}

/** Display names for the service's task ids. */
export const MEDIA_TASK_LABEL = Object.freeze({
  'text-to-image': 'Text → image',
  'image-edit': 'Edit image',
  'text-to-video': 'Text → video',
  'image-to-video': 'Image → video',
  'start-end-to-video': 'Start/end → video',
  'reference-to-video': 'Reference → video',
  'speech-to-text': 'Speech → text',
  'speaker-diarization': 'Speaker diarization',
})
