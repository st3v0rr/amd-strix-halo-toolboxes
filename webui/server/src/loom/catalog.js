import { badRequest } from '../lib/errors.js'
import { hfFetch } from '../models/hfapi.js'

/**
 * The Loom packages one can install: those published by loom-fun on Hugging
 * Face for the Strix Halo. The SDK's own catalog (`loom-fetch --list`) holds
 * only a handful of library examples; the packages worth running — Qwen4 among
 * them — live there.
 *
 * Only that one publisher: a Loom package carries GPU programs that loom-serve
 * runs as they are, and Loom itself assumes "trusted source packages". A repo
 * from anyone else is refused before anything is fetched.
 */
export const LOOM_PUBLISHER = 'loom-fun'
const REPO_RE = new RegExp(`^${LOOM_PUBLISHER}/[A-Za-z0-9._-]{1,96}$`)
const API = 'https://huggingface.co/api'
const RAW = 'https://huggingface.co'
const CACHE_MS = 10 * 60_000
const cache = new Map()

async function cached(key, load) {
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value
  const value = await load()
  cache.set(key, { at: Date.now(), value })
  return value
}

export function checkLoomRepo(repo) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw badRequest(`Only Loom packages from ${LOOM_PUBLISHER} on Hugging Face are allowed (e.g. ${LOOM_PUBLISHER}/Qwen-Qwen4-35B-A3B-loom).`)
  }
  return repo
}

/**
 * Packages for the Strix Halo, most downloaded first.
 *
 * @param {string} token Hugging Face token or ''
 * @param {string} [query]
 */
export async function searchLoomCatalog(token, query = '') {
  const q = String(query).trim().slice(0, 100)
  return cached(`search:${q}`, async () => {
    const params = new URLSearchParams({ author: LOOM_PUBLISHER, sort: 'downloads', direction: '-1', limit: '200' })
    params.append('filter', 'loom')
    params.append('filter', 'strix-halo')
    if (q) params.set('search', q)
    const models = await hfFetch(`${API}/models?${params}`, token)
    return (Array.isArray(models) ? models : []).map((m) => ({
      repo: m.id,
      downloads: m.downloads ?? 0,
      lastModified: m.lastModified ?? null,
      vision: (m.tags ?? []).includes('vision'),
      speculative: (m.tags ?? []).includes('speculative-decoding'),
    }))
  })
}

/**
 * The Strix Halo rows of a package README's performance table, as
 * `{metric, value, margin}` — "decode tok/s, short prompt", "96.0", "+94 %".
 * A package measured on several GPUs has a "### Strix Halo" section; one
 * measured only on the Strix Halo has its table right under "## Performance".
 * Either way the table ends at the next heading.
 *
 * @param {string} markdown
 */
export function parseStrixPerformance(markdown) {
  const text = String(markdown ?? '')
  let start = text.search(/^###\s+Strix Halo\b.*$/m)
  if (start < 0) start = text.search(/^##\s+Performance\b.*$/m)
  if (start < 0) return []
  const rest = text.slice(start).split('\n').slice(1)
  const rows = []
  for (const line of rest) {
    if (/^#{1,3}\s/.test(line)) break
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    if (cells.length < 2 || /^-+$/.test(cells[0].replace(/:/g, '')) || cells[0] === 'metric') continue
    if (!/tok\/s|accepted/.test(cells[0])) continue
    rows.push({ metric: cells[0], value: cells[1], margin: cells[2] ?? '' })
  }
  return rows
}

/** `base_model` from a README's front matter. */
export function parseBaseModel(markdown) {
  const front = /^---\n([\s\S]*?)\n---/.exec(String(markdown ?? ''))?.[1] ?? ''
  return /^base_model:\s*(\S+)/m.exec(front)?.[1] ?? null
}

/**
 * What a package offers: its model, the presets that run on a Strix Halo
 * (presets for another GPU, named after it, are left out), whether it is a
 * text model the Loom engine can serve, and its measured throughput.
 *
 * @param {string} token
 * @param {string} repo
 */
export async function loomPackageInfo(token, repo) {
  checkLoomRepo(repo)
  return cached(`info:${repo}`, async () => {
    const [card, readme] = await Promise.all([
      hfFetch(`${RAW}/${repo}/raw/main/model.json`, token),
      hfFetch(`${RAW}/${repo}/raw/main/README.md`, token, { text: true }).catch(() => ''),
    ])
    const services = card?.services && typeof card.services === 'object' ? card.services : {}
    const kinds = [...new Set(Object.values(services).map((s) => s?.kind).filter(Boolean))]
    const presets = Object.entries(card?.presets ?? {})
      .filter(([name]) => !/r9700|cdna|rdna4/i.test(name))
      .map(([name, p]) => ({
        name,
        context: p?.execution?.context_capacity ?? null,
        draftDepth: p?.execution?.draft_depth ?? null,
        service: p?.service ?? null,
      }))
    return {
      repo,
      id: card?.model?.id ?? null,
      title: card?.model?.name ?? repo.split('/')[1],
      baseModel: parseBaseModel(readme),
      text: kinds.includes('text'),
      kinds,
      presets,
      performance: parseStrixPerformance(readme),
    }
  })
}

/** Forget cached listings, so a test or a retry sees fresh data. */
export function clearLoomCatalogCache() {
  cache.clear()
}
