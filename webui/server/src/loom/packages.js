import fs from 'node:fs'
import path from 'node:path'

import { loomKeysDir } from '../config/paths.js'
import { badRequest, failedDependency } from '../lib/errors.js'
import { normalizeModelPath } from '../podman/argv.js'
import { safeResolve } from '../models/paths.js'

/**
 * Loom packages in the model tree, and the key files of Loom servers.
 *
 * A package is what `loom-fetch` installs: a directory with a `model.json`
 * card, the Loom programs and `parameter/*.gguf`. It lives in the same tree as
 * the GGUFs, usually below `loom/`, so a GGUF can serve both engines.
 */

const CARD = 'model.json'
/** Deep enough for `loom/<package>/model.json` and a level of grouping above. */
const MAX_DEPTH = 4
/** A scan never reads more directories than this, however the tree looks. */
const MAX_DIRS = 5000
const SKIP = new Set(['.cache', 'huggingface', 'node_modules', 'parameter', 'program'])

/** What a Loom card is: a model with an ID and named presets. */
function readCard(file) {
  let card
  try {
    card = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (!card || typeof card !== 'object') return null
  const presets = card.presets && typeof card.presets === 'object' ? Object.keys(card.presets) : []
  if (!card.model?.id || presets.length === 0) return null
  return { id: String(card.model.id), title: String(card.model.name ?? card.model.id), presets }
}

/** Whether a directory is a Loom package (a readable card with presets). */
export function isLoomPackageDir(dir) {
  return readCard(path.join(dir, CARD)) !== null
}

/** Bytes of the package's weights (parameter/), or null when unreadable. */
function weightBytes(dir) {
  try {
    let total = 0
    for (const entry of fs.readdirSync(path.join(dir, 'parameter'), { withFileTypes: true })) {
      if (entry.isFile()) total += fs.statSync(path.join(dir, 'parameter', entry.name)).size
    }
    return total
  } catch {
    return null
  }
}

function describe(modelsDir, dir, card) {
  return {
    path: path.relative(modelsDir, dir).split(path.sep).join('/'),
    id: card.id,
    title: card.title,
    presets: card.presets,
    sizeBytes: weightBytes(dir),
  }
}

/**
 * Every Loom package below the model tree, sorted by path.
 *
 * @param {string} modelsDir
 */
export function scanLoomPackages(modelsDir) {
  const root = path.resolve(modelsDir)
  const found = []
  let visited = 0
  const walk = (dir, depth) => {
    if (visited++ > MAX_DIRS) return
    const card = readCard(path.join(dir, CARD))
    if (card) {
      found.push(describe(root, dir, card))
      return // a package does not contain packages
    }
    if (depth >= MAX_DEPTH) return
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      // Links are not followed: a package is used where it lies, and a link
      // could lead out of the tree.
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP.has(entry.name)) continue
      walk(path.join(dir, entry.name), depth + 1)
    }
  }
  walk(root, 0)
  return found.sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * Check a package a server is about to start from, and pick its preset.
 *
 * Everything that would make the container exit on start is ruled out here,
 * since `--restart unless-stopped` would turn that into a loop: the path stays
 * in the tree, the card is readable, and the preset exists (or the card has
 * only one).
 *
 * @param {string} modelsDir
 * @param {string} modelPath package directory, relative to modelsDir
 * @param {string} [preset] '' for the card's own
 * @param {{anyPreset?: boolean}} [opts] anyPreset: only check that it is a package
 * @returns {{rel: string, id: string, presets: string[], preset: string}}
 */
export function checkLoomPackage(modelsDir, modelPath, preset = '', { anyPreset = false } = {}) {
  const rel = normalizeModelPath(modelPath).replace(/\/+$/, '').replace(/\/model\.json$/, '')
  const dir = safeResolve(modelsDir, rel)
  const card = readCard(path.join(dir, CARD))
  if (!card) {
    throw failedDependency(
      `No Loom package at ${rel}: a readable model.json with presets is missing there. Packages are installed by loom-fetch.`,
    )
  }
  if (preset && !card.presets.includes(preset)) {
    throw badRequest(`The package has no preset “${preset}”. Available: ${card.presets.join(', ')}.`)
  }
  if (!preset && !anyPreset && card.presets.length > 1) {
    throw badRequest(`The package has several presets (${card.presets.join(', ')}). Choose one.`)
  }
  return { rel, id: card.id, presets: card.presets, preset: preset || '' }
}

/* --------------------------------- keys ---------------------------------- */

/** Where a Loom server's key file lives. `name` has passed NAME_RE. */
export function loomKeyPath(name, dir = loomKeysDir) {
  return path.join(dir, `${name}.key`)
}

/**
 * Write a server's key, 0600 in a 0700 directory, replacing any old one in one
 * step: written to a fresh file first, then renamed over, so a container never
 * mounts a half-written key.
 */
export function writeLoomKey(name, key, dir = loomKeysDir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  fs.chmodSync(dir, 0o700)
  const target = loomKeyPath(name, dir)
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, `${key}\n`, { mode: 0o600, flag: 'wx' })
  fs.renameSync(temp, target)
  return target
}

/** A server's key, or '' when it has none on disk. */
export function readLoomKey(name, dir = loomKeysDir) {
  try {
    return fs.readFileSync(loomKeyPath(name, dir), 'utf8').trim()
  } catch {
    return ''
  }
}

export function removeLoomKey(name, dir = loomKeysDir) {
  fs.rmSync(loomKeyPath(name, dir), { force: true })
}
