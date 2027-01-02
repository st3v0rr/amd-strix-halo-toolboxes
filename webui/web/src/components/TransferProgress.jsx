import { useEffect, useState } from 'react'

import { formatBytes, formatDuration } from './format.js'

/** After this long without new bytes, events or network traffic a transfer counts as stalled. */
export const STALL_AFTER_S = 90
/** Up to this long since the last sign of life it counts as active. */
const ACTIVE_WITHIN_S = 15

/** The current time, ticking once a second while `enabled`. */
export function useNow(enabled = true) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!enabled) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [enabled])
  return now
}

/**
 * How alive a running transfer is, from its `activeAt` (the last moment bytes
 * landed, the downloader reported, or the network was busy).
 *
 * @returns {{state: 'active'|'quiet'|'stalled'|'unknown', seconds: number|null}}
 */
export function liveness(progress, now = Date.now()) {
  const at = progress?.activeAt ? Date.parse(progress.activeAt) : NaN
  if (!Number.isFinite(at)) return { state: 'unknown', seconds: null }
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds <= ACTIVE_WITHIN_S) return { state: 'active', seconds }
  if (seconds < STALL_AFTER_S) return { state: 'quiet', seconds }
  return { state: 'stalled', seconds }
}

/**
 * The one progress display every download uses (GGUF, Loom package, media API
 * model) and the generic job view: a bar, what it measures, how fast, and —
 * the part the old bars lacked — whether anything is happening at all.
 *
 * A bar that stands still says nothing on its own: Xet collects data in
 * memory for a while before it writes, and loom-fetch checks checksums
 * without moving a byte. So next to the bar there is a live indicator fed by
 * the server's `activeAt`, and a network rate when the bytes on disk do not
 * move but data arrives.
 *
 * @param {{job: object, progress?: object, compact?: boolean}} props
 */
export function TransferProgress({ job, progress, compact = false }) {
  const p = progress ?? job?.progress ?? null
  const status = job?.status
  const running = status === 'running'
  const now = useNow(running)

  if (status === 'queued') {
    return (
      <div className="stack-sm">
        <div className="progress">
          <div style={{ width: '0%' }} />
        </div>
        <span className="small faint">Wartet, bis ein laufender Download fertig ist …</span>
      </div>
    )
  }

  const pct = p?.pct ?? null
  const live = running ? liveness(p, now) : { state: 'unknown', seconds: null }
  // `estimated`: received over the network but not yet written (Xet writes a
  // file in one burst at the end) — said so rather than passed off as exact.
  const approx = p?.estimated ? '≈ ' : ''
  const bytes =
    p?.done != null && p?.total != null
      ? `${approx}${formatBytes(p.done)} / ${formatBytes(p.total)}${pct != null ? ` (${pct} %)` : ''}${p?.estimated ? ' empfangen' : ''}`
      : p?.done != null && p.done > 0
        ? `${formatBytes(p.done)}${pct != null ? ` (${pct} %)` : ''}`
        : pct != null
          ? `${pct} %`
          : null
  const files = p?.files?.total > 1 ? `${Math.min(p.files.done, p.files.total)}/${p.files.total} Dateien` : null
  const step = p?.step?.count > 1 ? `Schritt ${p.step.index}/${p.step.count}: ${p.step.label}` : (p?.step?.label ?? null)

  // Speed: bytes landing on disk when they do; otherwise the network, with
  // the reason the bar holds still.
  let speed = null
  if (running) {
    if (p?.rate) speed = `${approx}${formatBytes(p.rate)}/s${p.eta ? ` · noch ${formatDuration(p.eta)}` : ''}`
    else if (p?.net && live.state === 'active') {
      speed = `empfängt ${formatBytes(p.net)}/s${p.netScope === 'box' ? ' (ganze Box)' : ''}`
    }
  }

  return (
    <div className="stack-sm">
      {step && !compact ? <span className="small">{step}</span> : null}
      {running || status == null ? (
        <div
          className={`progress${pct == null ? ' progress-indeterminate' : ''}${live.state === 'stalled' ? ' progress-stalled' : ''}`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
        >
          <div style={{ width: `${pct ?? 100}%` }} />
        </div>
      ) : null}
      <div className="row-between small faint" style={{ gap: 8, flexWrap: 'wrap' }}>
        <span>
          {[bytes, files].filter(Boolean).join(' · ') || job?.message || (running ? 'Startet …' : '')}
        </span>
        {speed ? <span className="nowrap">{speed}</span> : null}
      </div>
      {running ? <Liveness live={live} phase={p?.phase ?? job?.message} stepLabel={compact ? step : null} /> : null}
    </div>
  )
}

function Liveness({ live, phase, stepLabel }) {
  const text =
    live.state === 'active'
      ? 'aktiv'
      : live.state === 'quiet'
        ? `ruhig seit ${formatDuration(live.seconds)}`
        : live.state === 'stalled'
          ? `seit ${formatDuration(live.seconds)} keine Daten — hängt der Download?`
          : 'läuft'
  const detail = [stepLabel, phase].filter(Boolean).join(' · ')
  return (
    <div className={`small liveness liveness-${live.state}`} title={detail || undefined}>
      <span className="liveness-dot" aria-hidden="true" />
      <span>{text}</span>
      {detail ? <span className="faint truncate"> · {detail}</span> : null}
    </div>
  )
}
