/**
 * The one table from a raw state word (podman's, a job's, a stream's, a
 * network link's) to what the UI shows: a label and a tone. Tones map onto the
 * badge and dot classes: ok, warn, danger, info, or '' for neutral.
 *
 * Nothing shows a raw state word to the user; unknown ones are capitalised.
 */

const capitalise = (s) => (s ? String(s).charAt(0).toUpperCase() + String(s).slice(1) : '–')

/** A container as podman reports it (`State`). */
const CONTAINER = {
  running: { label: 'Running', tone: 'ok' },
  exited: { label: 'Stopped', tone: 'danger' },
  stopped: { label: 'Stopped', tone: 'danger' },
  created: { label: 'Created', tone: 'warn' },
  configured: { label: 'Created', tone: 'warn' },
  initialized: { label: 'Created', tone: 'warn' },
  paused: { label: 'Paused', tone: 'warn' },
  restarting: { label: 'Restarting', tone: 'warn' },
  stopping: { label: 'Stopping', tone: 'warn' },
  removing: { label: 'Removing', tone: 'warn' },
  dead: { label: 'Dead', tone: 'danger' },
}

export function containerState(state) {
  return CONTAINER[state] ?? { label: capitalise(state), tone: 'warn' }
}

/**
 * A job. `running` is worded by the job's kind where one is given, so a
 * conversion does not say "Downloading".
 */
const JOB = {
  queued: { label: 'Queued', tone: '' },
  running: { label: 'Running', tone: 'info' },
  done: { label: 'Done', tone: 'ok' },
  failed: { label: 'Failed', tone: 'danger' },
  cancelled: { label: 'Cancelled', tone: 'warn' },
  interrupted: { label: 'Interrupted', tone: 'warn' },
}

const RUNNING_BY_TYPE = {
  'model-download': 'Downloading',
  'media-model-fetch': 'Downloading',
  'loom-fetch': 'Downloading',
  'loom-convert': 'Converting',
  'image-pull': 'Pulling',
  'feature-detect': 'Detecting',
  'app-update': 'Updating',
}

export function jobStatus(status, type) {
  const base = JOB[status] ?? { label: capitalise(status), tone: '' }
  if (status === 'running' && RUNNING_BY_TYPE[type]) return { ...base, label: RUNNING_BY_TYPE[type] }
  return base
}

/** A live event stream (api/sse.js). */
const CONNECTION = {
  open: { label: 'Live', tone: 'ok' },
  connecting: { label: 'Connecting', tone: 'warn' },
  reconnecting: { label: 'Reconnecting', tone: 'warn' },
  idle: { label: 'Idle', tone: '' },
  closed: { label: 'Disconnected', tone: 'danger' },
}

export function connectionState(state) {
  return CONNECTION[state] ?? { label: capitalise(state), tone: 'warn' }
}

/** A network interface's `operstate` from sysfs. */
const LINK = {
  up: { label: 'Up', tone: 'ok' },
  down: { label: 'Down', tone: 'danger' },
  dormant: { label: 'Dormant', tone: 'warn' },
  lowerlayerdown: { label: 'Down', tone: 'danger' },
  notpresent: { label: 'Not present', tone: 'danger' },
  testing: { label: 'Testing', tone: 'warn' },
  unknown: { label: 'Unknown', tone: '' },
}

export function linkState(operstate) {
  return LINK[operstate] ?? { label: capitalise(operstate), tone: '' }
}

export const badgeClass = (tone) => `badge${tone ? ` badge-${tone}` : ''}`
export const dotClass = (tone) => `dot${tone ? ` dot-${tone}` : ''}`
