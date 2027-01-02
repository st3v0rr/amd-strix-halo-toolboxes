import { useEffect, useRef, useState } from 'react'

/**
 * Wait for the service to come back after a restart, then reload the page.
 *
 * Used by "Restart service" (Settings) and "Apply update" (Updates). Both
 * reload hard rather than refetch: after an update the asset hashes change,
 * so a soft refresh would keep the old bundle.
 *
 * `isBack` is an async probe that says whether the restart is over — the
 * service answering /health, or /version reporting a new commit. A probe that
 * throws counts as "not yet": mid-restart nothing answers. It is held in a ref,
 * so callers can pass an inline function.
 *
 * The first probe waits `delayMs`, or it would hit the old process on its way
 * down and report success at once.
 *
 * @param {() => Promise<boolean>} isBack
 * @param {{ active: boolean, delayMs?: number, intervalMs?: number, timeoutMs?: number }} options
 * @returns {{ timedOut: boolean }} `timedOut` once `timeoutMs` passed without success
 */
export function useReloadAfterRestart(
  isBack,
  { active, delayMs = 1500, intervalMs = 2000, timeoutMs = 180_000 },
) {
  const probe = useRef(isBack)
  probe.current = isBack
  const [timedOut, setTimedOut] = useState(false)

  useEffect(() => {
    if (!active) return undefined
    let stopped = false
    let timer = null
    const deadline = Date.now() + timeoutMs
    setTimedOut(false)

    const tick = async () => {
      if (stopped) return
      let back
      try {
        back = await probe.current()
      } catch {
        back = false
      }
      if (stopped) return
      if (back) {
        window.location.reload()
        return
      }
      if (Date.now() >= deadline) {
        setTimedOut(true)
        return
      }
      timer = setTimeout(tick, intervalMs)
    }

    timer = setTimeout(tick, delayMs)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [active, delayMs, intervalMs, timeoutMs])

  return { timedOut }
}
