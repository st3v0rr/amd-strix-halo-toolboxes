/**
 * The server form that both the start dialog and the profile dialog show, as
 * plain functions: defaults, switching the engine, what is wrong with a form,
 * and the bodies POST /servers and POST/PUT /profiles take.
 */
import { IMAGE_REPO, NAME_RE, PORT_MAX, PORT_MIN, SERVER_DEFAULTS } from '../../../../shared/constants.js'
import { normalizeRpcPeers } from '../../../../shared/rpc.js'

export const LOOM_IMAGE = `${IMAGE_REPO}:loom`

/**
 * Every field the form expects to exist. `rpcPeerText` is the RPC nodes as
 * typed — kept raw so a half-typed address is not rewritten under the cursor,
 * and only normalised when sent. `nameTouched` stops the name from following
 * the chosen model once it was edited by hand.
 */
export const EMPTY_SERVER_FORM = {
  engine: 'llama',
  loomPreset: '',
  name: '',
  nameTouched: false,
  image: SERVER_DEFAULTS.image,
  modelPath: '',
  mmprojPath: '',
  specType: '',
  specDraftModel: '',
  specDraftNMax: null,
  port: SERVER_DEFAULTS.port,
  ctxSize: SERVER_DEFAULTS.ctxSize,
  gpuLayers: SERVER_DEFAULTS.gpuLayers,
  threads: SERVER_DEFAULTS.threads,
  apiKey: '',
  extraArgs: '',
  rpcPeerText: '',
}

/** A form from a profile, a draft or a partial `initial`. */
export function serverForm(values = {}) {
  const { rpcPeers, ...rest } = values
  return {
    ...EMPTY_SERVER_FORM,
    ...rest,
    rpcPeerText: Array.isArray(rpcPeers) ? rpcPeers.join('\n') : (rest.rpcPeerText ?? ''),
  }
}

/**
 * The image and the model follow the engine: a GGUF is no Loom package and a
 * package no GGUF.
 */
export function switchEngine(form, engine, defaultImage) {
  if (form.engine === engine) return form
  return {
    ...form,
    engine,
    image: engine === 'loom' ? LOOM_IMAGE : (defaultImage ?? SERVER_DEFAULTS.image),
    modelPath: '',
    loomPreset: '',
    mmprojPath: '',
    specType: '',
    specDraftModel: '',
    specDraftNMax: null,
  }
}

const toName = (s) => (s ?? '').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 63)

/**
 * A name from the chosen model, unless it was typed by hand: a GGUF's folder
 * (the name one thinks in), a Loom package's last path segment.
 */
export function suggestName(form, modelPath) {
  if (form.nameTouched || !modelPath) return form.name
  const part = form.engine === 'loom' ? modelPath.split('/').pop() : modelPath.split('/')[0]
  return toName(part) || form.name
}

export function rpcPeersOf(form) {
  return normalizeRpcPeers(form.rpcPeerText)
}

const intBetween = (value, min, max) => Number.isInteger(value) && value >= min && value <= max

/**
 * Field → message for what the form can tell on its own; empty when it can be
 * sent. The server checks all of it again. A missing model has no message —
 * the submit button stays disabled and the picker says what to pick.
 *
 * @returns {Record<string, string>}
 */
export function serverFormErrors(form) {
  const errors = {}
  if (!NAME_RE.test(form.name))
    errors.name = 'Up to 63 letters, digits, dots, underscores and hyphens, starting with a letter or digit.'
  if (!intBetween(form.port, PORT_MIN, PORT_MAX)) errors.port = `Between ${PORT_MIN} and ${PORT_MAX}.`
  if (form.engine !== 'loom') {
    if (!intBetween(form.gpuLayers, 0, 9999)) errors.gpuLayers = 'Between 0 and 9999.'
    if (!intBetween(form.threads, 1, 512)) errors.threads = 'Between 1 and 512.'
    const { invalid } = rpcPeersOf(form)
    if (invalid.length) errors.rpcPeers = `Not a valid address: ${invalid.join(', ')}.`
  }
  return errors
}

/** Whether the form can be sent: no errors and a model chosen. */
export function serverFormReady(form) {
  return Boolean(form.modelPath) && Object.keys(serverFormErrors(form)).length === 0
}

/** The POST /servers body. Loom takes none of the llama-server fields. */
export function startBody(form, replace) {
  if (form.engine === 'loom') {
    const body = {
      engine: 'loom',
      name: form.name,
      image: form.image,
      modelPath: form.modelPath,
      port: form.port,
      replace,
    }
    if (form.apiKey) body.apiKey = form.apiKey
    if (form.loomPreset) body.loomPreset = form.loomPreset
    if (form.extraArgs) body.extraArgs = form.extraArgs
    return body
  }
  const body = {
    name: form.name,
    image: form.image,
    modelPath: form.modelPath,
    port: form.port,
    ctxSize: form.ctxSize,
    gpuLayers: form.gpuLayers,
    threads: form.threads,
    replace,
  }
  if (form.apiKey) body.apiKey = form.apiKey
  if (form.extraArgs) body.extraArgs = form.extraArgs
  if (form.mmprojPath) body.mmprojPath = form.mmprojPath
  if (form.specType) {
    body.specType = form.specType
    body.specDraftModel = form.specDraftModel
    if (form.specDraftNMax != null) body.specDraftNMax = form.specDraftNMax
  }
  const { peers } = rpcPeersOf(form)
  if (peers.length) body.rpcPeers = peers
  return body
}

/**
 * The POST/PUT /profiles body. An empty API key is left out: a new profile
 * then gets a random one, an edited one keeps its own.
 */
export function profileBody(form, autostart) {
  const isLoom = form.engine === 'loom'
  const body = {
    name: form.name,
    engine: form.engine,
    image: form.image,
    modelPath: form.modelPath,
    loomPreset: isLoom ? form.loomPreset : '',
    mmprojPath: isLoom ? '' : form.mmprojPath,
    specType: isLoom ? '' : form.specType,
    specDraftModel: isLoom || !form.specType ? '' : form.specDraftModel,
    specDraftNMax: isLoom || !form.specType ? null : form.specDraftNMax,
    port: form.port,
    ctxSize: form.ctxSize,
    gpuLayers: form.gpuLayers,
    threads: form.threads,
    extraArgs: form.extraArgs,
    rpcPeers: isLoom ? [] : rpcPeersOf(form).peers,
    autostart: Boolean(autostart),
  }
  if (form.apiKey) body.apiKey = form.apiKey
  return body
}
