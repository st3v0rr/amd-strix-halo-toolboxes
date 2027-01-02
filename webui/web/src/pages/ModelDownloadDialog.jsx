import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { get, post, qs } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, formatNumber, plural } from '../components/format.js'
import { SearchBar } from '../components/ui.jsx'
import { PartsBadge } from '../components/PartsBadge.jsx'

/**
 * Find a repository on Hugging Face, pick quantisations, download.
 *
 * Picking any part of a multi-file model selects all of its parts, since an
 * incomplete set cannot be loaded.
 */
export function ModelDownloadDialog({ onClose }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [query, setQuery] = useState('')
  const [submitted, setSubmitted] = useState('')
  const [repo, setRepo] = useState(null)
  const [selected, setSelected] = useState(new Set())

  const search = useQuery({
    queryKey: ['hf-search', submitted],
    queryFn: () => get(`/models/hf/search${qs({ q: submitted })}`),
    enabled: submitted.length > 0,
    retry: false,
  })

  const files = useQuery({
    queryKey: ['hf-files', repo],
    queryFn: () => get(`/models/hf/files${qs({ repo })}`),
    enabled: Boolean(repo),
    retry: false,
  })

  // Grouped by quantisation, not by folder: these repos keep most quants flat
  // in the root, so folders would collapse two dozen choices into one row.
  const groups = useMemo(() => files.data?.groups ?? [], [files.data])
  const models = useMemo(() => groups.filter((g) => !g.projector), [groups])
  const projectors = useMemo(() => groups.filter((g) => g.projector), [groups])

  const selectedBytes = useMemo(() => {
    let sum = 0
    for (const file of files.data?.files ?? []) if (selected.has(file.path)) sum += file.size
    return sum
  }, [files.data, selected])

  // The dialog is done once the job exists: the queue on the models page owns
  // progress from here, so it survives closing this window.
  const start = useMutation({
    mutationFn: () => post('/models/downloads', { repo, include: [...selected] }),
    onSuccess: () => {
      toast.success('Download started — progress is shown under “Downloads”.')
      queryClient.invalidateQueries({ queryKey: ['jobs', 'model-download'] })
      onClose()
    },
  })

  // Selecting a group always takes all of its files: a multi-part model is
  // unusable unless it is complete.
  function toggleGroup(group) {
    setSelected((prev) => {
      const next = new Set(prev)
      const allIn = group.files.every((f) => next.has(f))
      for (const file of group.files) {
        if (allIn) next.delete(file)
        else next.add(file)
      }
      return next
    })
  }

  const pickRepo = (id) => {
    setRepo(id)
    setSelected(new Set())
    start.reset()
  }

  return (
    <Modal
      title="Download model"
      wide
      onClose={start.isPending ? () => {} : onClose}
      footer={
        <>
          <span className="grow small faint">
            {selected.size > 0
              ? `${plural(selected.size, 'file')}, ${formatBytes(selectedBytes)}`
              : 'Nothing selected'}
          </span>
          <button type="button" className="btn" onClick={onClose} disabled={start.isPending}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={selected.size === 0 || start.isPending}
            onClick={() => start.mutate()}
          >
            {start.isPending ? 'Starting…' : 'Download'}
          </button>
        </>
      }
    >
      <div className="stack">
        <SearchBar
          value={query}
          onChange={setQuery}
          onSearch={(q) => {
            setSubmitted(q)
            pickRepo(null)
          }}
          placeholder="Search, e.g. unsloth Qwen3 GGUF"
          label="Search Hugging Face"
          busy={search.isFetching}
        />

        {search.isError ? <div className="alert alert-danger small">{search.error.message}</div> : null}

        {!repo && search.data ? (
          search.data.results.length === 0 ? (
            <div className="empty small">No matches.</div>
          ) : (
            <div className="picker">
              {search.data.results.map((r) => (
                <button type="button" key={r.id} className="picker-item" onClick={() => pickRepo(r.id)}>
                  <span className="grow truncate">
                    <strong>{r.id}</strong> {r.gated ? <span className="badge badge-warn">gated</span> : null}
                  </span>
                  <span className="small faint nowrap">{formatNumber(r.downloads)} downloads</span>
                </button>
              ))}
            </div>
          )
        ) : null}

        {repo ? (
          <div className="stack-sm">
            <div className="row-between">
              <strong className="truncate">{repo}</strong>
              <button type="button" className="btn btn-sm btn-ghost" onClick={() => pickRepo(null)}>
                Choose another repository
              </button>
            </div>

            {files.isLoading ? <div className="empty small">Reading files…</div> : null}
            {files.isError ? <div className="alert alert-danger small">{files.error.message}</div> : null}

            {files.data && groups.length === 0 ? (
              <div className="empty small">This repository has no GGUF files.</div>
            ) : null}

            {models.length ? (
              <>
                <span className="small faint">Quantisations</span>
                <div className="picker">
                  {models.map((group) => (
                    <GroupRow key={group.key} group={group} selected={selected} onToggle={toggleGroup} />
                  ))}
                </div>
              </>
            ) : null}

            {projectors.length ? (
              <>
                <span className="small faint">
                  Vision projectors — not a model of their own, but what a vision model needs for image input
                  (llama-server: <code>--mmproj</code>).
                </span>
                <div className="picker">
                  {projectors.map((group) => (
                    <GroupRow key={group.key} group={group} selected={selected} onToggle={toggleGroup} />
                  ))}
                </div>
              </>
            ) : null}
          </div>
        ) : null}

        {start.isError ? <div className="alert alert-danger small">{start.error.message}</div> : null}
      </div>
    </Modal>
  )
}

/** One selectable quantisation (a single file or all parts of one). */
function GroupRow({ group, selected, onToggle }) {
  const allIn = group.files.every((f) => selected.has(f))
  const someIn = !allIn && group.files.some((f) => selected.has(f))

  return (
    <label className={`picker-item${allIn ? ' selected' : ''}`}>
      <input
        type="checkbox"
        className="mt-1"
        checked={allIn}
        ref={(el) => el && (el.indeterminate = someIn)}
        onChange={() => onToggle(group)}
      />
      <span className="grow truncate">
        <strong>{group.quant}</strong>
        <br />
        {group.expectedShards > 1 ? (
          <span className="small">
            <PartsBadge group={group} />
          </span>
        ) : (
          <span className="mono">{group.files[0]?.split('/').pop()}</span>
        )}
      </span>
      <span className="small nowrap right">{formatBytes(group.totalBytes)}</span>
    </label>
  )
}
