import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { get } from '../api/client.js'
import { PartsBadge } from './PartsBadge.jsx'
import { formatBytes } from './format.js'
import { QueryState } from './ui.jsx'

/**
 * Pick a model from what is actually on disk.
 *
 * Only the first part is selectable — that is the only path llama.cpp accepts
 * for a multi-part model — and incomplete models are shown but disabled, since
 * starting one would fail at load time.
 */
export function ModelPicker({ value, onChange }) {
  const [filter, setFilter] = useState('')
  const models = useQuery({
    queryKey: ['models'],
    queryFn: () => get('/models'),
  })

  const groups = useMemo(() => {
    const all = models.data?.groups ?? []
    const needle = filter.trim().toLowerCase()
    if (!needle) return all
    return all.filter((g) => g.key.toLowerCase().includes(needle))
  }, [models.data, filter])

  return (
    <QueryState
      query={models}
      isEmpty={(d) => (d.groups ?? []).length === 0}
      empty={
        <>
          No models yet. Use “Download model” on the <Link to="/models">llama.cpp models</Link> page to get
          one.
        </>
      }
    >
      <div className="stack-sm">
        <input
          type="search"
          placeholder="Filter models…"
          aria-label="Filter models"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {groups.length === 0 ? (
          <div className="empty small">No matches.</div>
        ) : (
          <div className="picker">
            {groups.map((group) => {
              const selected = value === group.primary
              return (
                <button
                  type="button"
                  key={group.key}
                  className={`picker-item${selected ? ' selected' : ''}`}
                  aria-pressed={selected}
                  disabled={!group.complete}
                  onClick={() => onChange(group.primary)}
                  title={group.primary}
                >
                  <span className="grow truncate">
                    <strong>{group.name}</strong>
                    <br />
                    <span className="mono">{group.dir || '.'}</span>
                  </span>
                  <span className="right nowrap small">
                    {formatBytes(group.totalBytes)}
                    {group.expectedShards > 1 ? (
                      <>
                        <br />
                        <PartsBadge group={group} />
                      </>
                    ) : null}
                  </span>
                </button>
              )
            })}
          </div>
        )}
      </div>
    </QueryState>
  )
}
