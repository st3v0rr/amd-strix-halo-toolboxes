import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { get, qs } from '../../api/client.js'
import { formatNumber } from '../../components/format.js'
import { QueryState, SearchBar } from '../../components/ui.jsx'

/**
 * One loom-fun package's card as Hugging Face has it: presets with their
 * context size, the model, and the throughput its card measured. Cached, so
 * the fetch and the convert dialog share it.
 */
export function useLoomPackageInfo(repo) {
  return useQuery({
    queryKey: ['loom-info', repo],
    queryFn: () => get(`/models/loom/info${qs({ repo })}`),
    enabled: Boolean(repo),
    staleTime: 10 * 60_000,
  })
}

/**
 * Search loom-fun's catalog of Strix Halo packages and pick one. Used by
 * "Download package" and by "Convert GGUF" (for the template).
 *
 * @param {object} props
 * @param {string|null} props.value selected repository
 * @param {(repo: string) => void} props.onChange
 * @param {string} [props.placeholder]
 * @param {boolean} [props.compact] smaller list, no badges or download counts
 */
export function LoomCatalogPicker({ value, onChange, placeholder = 'Search, e.g. qwen4', compact = false }) {
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')

  const catalog = useQuery({
    queryKey: ['loom-catalog', search],
    queryFn: () => get(`/models/loom/catalog${qs({ q: search })}`),
    staleTime: 5 * 60_000,
  })

  return (
    <div className="stack-sm">
      <SearchBar
        value={query}
        onChange={setQuery}
        onSearch={setSearch}
        placeholder={placeholder}
        label="Search Loom packages"
        busy={catalog.isFetching && Boolean(search)}
      />
      {search ? (
        <div className="row small faint">
          <span>Matches for “{search}”.</span>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => {
              setQuery('')
              setSearch('')
            }}
          >
            Show all
          </button>
        </div>
      ) : null}
      <QueryState
        query={catalog}
        loading="Searching…"
        isEmpty={(data) => (data.packages ?? []).length === 0}
        empty={search ? 'No matches.' : 'No packages found.'}
      >
        {(data) => (
          <div className={`picker${compact ? ' picker-sm' : ''}`}>
            {data.packages.map((p) => (
              <button
                type="button"
                key={p.repo}
                className={`picker-item${p.repo === value ? ' selected' : ''}`}
                aria-pressed={p.repo === value}
                onClick={() => onChange(p.repo)}
              >
                <strong className="grow truncate">{p.repo.replace(/^loom-fun\//, '')}</strong>
                {compact ? null : (
                  <span className="right nowrap small">
                    {p.vision ? <span className="badge badge-info">Vision</span> : null}{' '}
                    <span className="faint">{formatNumber(p.downloads)} downloads</span>
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </QueryState>
    </div>
  )
}
