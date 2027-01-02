/**
 * Shared display helpers.
 *
 * One locale for every number and date the UI shows: British English gives
 * English words with a 24-hour clock and day-month order, which reads right
 * next to the English UI text without switching the clock to AM/PM.
 */
export const LOCALE = 'en-GB'

export function formatBytes(bytes, digits = 1) {
  if (bytes === null || bytes === undefined || Number.isNaN(bytes)) return '–'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = Number(bytes)
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(unit === 0 ? 0 : digits)} ${units[unit]}`
}

/**
 * A size given in decimal gigabytes (the media API's memory estimates), shown
 * in the same binary units as every other size in the UI.
 */
export function formatGB(gb, digits = 0) {
  if (gb === null || gb === undefined || Number.isNaN(gb)) return '–'
  return formatBytes(Number(gb) * 1e9, digits)
}

export function formatNumber(n, options) {
  return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString(LOCALE, options) : '–'
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '–'
  const s = Math.round(seconds)
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min ${s % 60} s`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

/** Uptime: days once it runs longer than one. */
export function formatUptime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '–'
  const days = Math.floor(seconds / 86400)
  if (days < 1) return formatDuration(seconds)
  const hours = Math.floor((seconds % 86400) / 3600)
  return `${days} ${days === 1 ? 'day' : 'days'} ${hours} h`
}

export function formatDate(iso) {
  if (!iso) return '–'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleString(LOCALE, { dateStyle: 'medium', timeStyle: 'short' })
}

/** A network link's speed, given in Mbit/s as the kernel reports it. */
export function formatLinkSpeed(mbit) {
  if (!mbit) return null
  if (mbit < 1000) return `${mbit} Mbit/s`
  return `${formatNumber(mbit / 1000, { maximumFractionDigits: 1 })} Gbit/s`
}

/** A context size in tokens, the way model cards write it: 32k, 1M. */
export function formatContext(n) {
  if (!Number.isFinite(n)) return '–'
  if (n >= 1048576) return `${formatNumber(n / 1048576, { maximumFractionDigits: 1 })}M`
  if (n >= 1024) return `${Math.round(n / 1024)}k`
  return String(n)
}

/** Short image label: the tag alone when it comes from the known repository. */
export function shortImage(image) {
  if (!image) return '–'
  const colon = image.lastIndexOf(':')
  return colon > 0 ? image.slice(colon + 1) : image
}

/** Count with a noun: plural("file", 1) → "1 file", plural("file", 3) → "3 files". */
export function plural(n, one, many = `${one}s`) {
  return `${formatNumber(n)} ${n === 1 ? one : many}`
}
