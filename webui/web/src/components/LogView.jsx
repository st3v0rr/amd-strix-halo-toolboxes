import { useCallback, useEffect, useRef, useState } from 'react'

import { useEventStream } from '../api/sse.js'
import { connectionState } from './status.js'
import { Section, StateBadge } from './ui.jsx'

const MAX_LINES = 2000

/**
 * A server's live log, as a card of its own.
 *
 * Auto-scroll only while the view is already at the bottom — otherwise reading
 * back through a stack trace becomes impossible as new lines arrive.
 */
export function LogView({ name }) {
  const [lines, setLines] = useState([])
  const [pinned, setPinned] = useState(true)
  const boxRef = useRef(null)

  const onLine = useCallback((data) => {
    setLines((prev) => {
      const next = prev.length >= MAX_LINES ? prev.slice(prev.length - MAX_LINES + 1) : prev.slice()
      next.push(data.line)
      return next
    })
  }, [])

  const onClosed = useCallback(() => {
    setLines((prev) => [...prev, '[webui] The log stream ended.'])
  }, [])

  const state = useEventStream(name ? `/servers/${encodeURIComponent(name)}/logs/events` : null, {
    line: onLine,
    closed: onClosed,
  })

  useEffect(() => {
    if (pinned && boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight
  }, [lines, pinned])

  function onScroll() {
    const el = boxRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24
    setPinned(atBottom)
  }

  return (
    <Section
      title="Logs"
      actions={
        <>
          <StateBadge state={connectionState(state)} />
          {!pinned ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setPinned(true)
                if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight
              }}
            >
              Jump to end
            </button>
          ) : null}
          {/* Only empties this view; the container's log stays as it is. */}
          <button type="button" className="btn btn-sm" onClick={() => setLines([])}>
            Clear view
          </button>
        </>
      }
    >
      <pre className="logbox" ref={boxRef} onScroll={onScroll}>
        {lines.length ? lines.join('\n') : 'No output yet.'}
      </pre>
    </Section>
  )
}
