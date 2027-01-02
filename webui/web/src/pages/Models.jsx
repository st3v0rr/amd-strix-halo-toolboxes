import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { del, get, post, qs } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, formatDate, plural } from '../components/format.js'
import { QueryState, Section } from '../components/ui.jsx'
import { ModelDownloadDialog } from './ModelDownloadDialog.jsx'
import { ModelDownloadQueue } from './ModelDownloadQueue.jsx'
import { StartServerDialog } from './StartServerDialog.jsx'
import { DeleteSummary } from './models/DeleteSummary.jsx'
import { PartsBadge } from '../components/PartsBadge.jsx'
import { DiskSummary } from './models/DiskSummary.jsx'

/** The servers using one of these files, as links — or a dash. */
function UsedBy({ names }) {
  if (!names.length) return <span className="faint">–</span>
  return (
    <div className="stack-xs">
      {names.map((name) => (
        <Link key={name} to={`/servers/${encodeURIComponent(name)}`}>
          {name}
        </Link>
      ))}
    </div>
  )
}

export function Models() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [pendingDelete, setPendingDelete] = useState(null)
  const [startFrom, setStartFrom] = useState(null)
  const [downloading, setDownloading] = useState(false)

  const models = useQuery({
    queryKey: ['models'],
    queryFn: () => get('/models'),
  })
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => get('/servers'),
  })

  const refresh = useMutation({
    mutationFn: () => post('/models/refresh'),
    onSuccess: (data) => {
      queryClient.setQueryData(['models'], data)
      toast.success('Model directory rescanned.')
    },
    onError: (err) => toast.error(err),
  })

  const remove = useMutation({
    mutationFn: ({ key, force }) => del(`/models${qs({ key, force: force ? '1' : '' })}`),
    onSuccess: (result, { name }) => {
      toast.success(
        `${name}: ${plural(result.deleted.length, 'file')} deleted, ${formatBytes(result.freedBytes)} freed.`,
      )
      setPendingDelete(null)
      queryClient.invalidateQueries({ queryKey: ['models'] })
      queryClient.invalidateQueries({ queryKey: ['servers'] })
    },
    onError: (err) => {
      // A server started since the list was drawn: say so and offer to stop it.
      setPendingDelete((p) =>
        p
          ? err.code === 'conflict'
            ? {
                ...p,
                blockedBy: err.details?.servers ?? [],
                error: null,
                message: err.message,
              }
            : { ...p, error: err.message }
          : p,
      )
    },
  })

  // The same test as the server's: a file is in use when a server's model or
  // vision projector is one of its files.
  const usedBy = (files) =>
    (servers.data?.servers ?? [])
      .filter((s) => files.includes(s.modelPath) || files.includes(s.mmprojPath))
      .map((s) => s.name)

  const data = models.data
  const groups = data?.groups ?? []
  const projectors = data?.projectors ?? []

  return (
    <>
      <PageHead
        title="llama.cpp models"
        description={
          data ? (
            <>
              GGUF files that llama-server runs, in <code>{data.modelsDir}</code>.
            </>
          ) : (
            'GGUF files that llama-server runs, in the model directory.'
          )
        }
      >
        <button className="btn" type="button" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
          {refresh.isPending ? 'Rescanning…' : 'Rescan'}
        </button>
        <button className="btn btn-primary" type="button" onClick={() => setDownloading(true)}>
          Download model
        </button>
      </PageHead>

      {data ? (
        <DiskSummary
          disk={data.disk}
          entries={
            plural(groups.length, 'model') +
            (projectors.length ? ` and ${plural(projectors.length, 'vision projector')}` : '')
          }
          totalBytes={
            groups.reduce((sum, g) => sum + g.totalBytes, 0) + projectors.reduce((sum, p) => sum + p.size, 0)
          }
        />
      ) : null}

      {data?.unreadable ? (
        <div className="alert alert-danger">The model directory cannot be read: {data.unreadable}</div>
      ) : null}

      {data?.partials?.length ? (
        <div className="alert alert-info small">
          {plural(data.partials.length, 'incomplete file')} in the directory — probably a running or cancelled
          download.
        </div>
      ) : null}

      <ModelDownloadQueue />

      <QueryState
        query={models}
        isEmpty={(d) => (d.groups ?? []).length === 0}
        empty="No models yet. Use “Download model” to get one."
      >
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Model</th>
                <th className="num">Size</th>
                <th>Parts</th>
                <th>Modified</th>
                <th>Used by</th>
                <th className="actions" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => {
                const users = usedBy(group.files)
                return (
                  <tr key={group.key}>
                    <td>
                      <strong>{group.name}</strong>
                      <span className="cell-path small faint mono" title={group.dir || '.'}>
                        {group.dir || '.'}
                      </span>
                    </td>
                    <td className="num">{formatBytes(group.totalBytes)}</td>
                    <td className="small">
                      <PartsBadge group={group} />
                    </td>
                    <td className="small faint nowrap">{formatDate(group.mtime)}</td>
                    <td className="small">
                      <UsedBy names={users} />
                    </td>
                    <td className="actions">
                      <div className="row-end">
                        {!group.complete ? <span className="small faint">Parts missing</span> : null}
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={!group.complete}
                          onClick={() => setStartFrom(group.primary)}
                        >
                          Start server
                        </button>
                        {users.length ? <span className="small faint">In use</span> : null}
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={users.length > 0}
                          onClick={() =>
                            setPendingDelete({
                              key: group.key,
                              title: 'Delete model',
                              name: group.name,
                              files: group.files.length,
                              bytes: group.totalBytes,
                            })
                          }
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </QueryState>

      {projectors.length ? (
        <Section
          title="Vision projectors"
          description={
            <>
              Belong to a vision model and are passed as <code>--mmproj</code> when a server starts. They
              cannot be started on their own.
            </>
          }
          className="table-wrap"
        >
          <table className="table">
            <thead>
              <tr>
                <th>File</th>
                <th className="num">Size</th>
                <th>Modified</th>
                <th>Used by</th>
                <th className="actions" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {projectors.map((p) => {
                const users = usedBy([p.rel])
                return (
                  <tr key={p.rel}>
                    <td>
                      <strong>{p.file}</strong>
                      <span className="cell-path small faint mono" title={p.dir || '.'}>
                        {p.dir || '.'}
                      </span>
                    </td>
                    <td className="num">{formatBytes(p.size)}</td>
                    <td className="small faint nowrap">{formatDate(p.mtime)}</td>
                    <td className="small">
                      <UsedBy names={users} />
                    </td>
                    <td className="actions">
                      <div className="row-end">
                        {users.length ? <span className="small faint">In use</span> : null}
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={users.length > 0}
                          onClick={() =>
                            setPendingDelete({
                              key: p.rel,
                              title: 'Delete vision projector',
                              name: p.file,
                              files: 1,
                              bytes: p.size,
                            })
                          }
                        >
                          Delete
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </Section>
      ) : null}

      {downloading ? <ModelDownloadDialog onClose={() => setDownloading(false)} /> : null}

      {startFrom ? (
        <StartServerDialog initial={{ modelPath: startFrom }} onClose={() => setStartFrom(null)} />
      ) : null}

      {pendingDelete ? (
        <ConfirmDialog
          title={pendingDelete.title}
          danger
          confirmLabel={pendingDelete.blockedBy?.length ? 'Stop and delete' : 'Delete'}
          busyLabel="Deleting…"
          busy={remove.isPending}
          message={
            <DeleteSummary name={pendingDelete.name} files={pendingDelete.files} bytes={pendingDelete.bytes}>
              {pendingDelete.blockedBy?.length ? (
                <div className="alert alert-warn small">
                  {pendingDelete.message}{' '}
                  {pendingDelete.blockedBy.length === 1
                    ? 'That server is stopped first.'
                    : 'Those servers are stopped first.'}
                </div>
              ) : null}
              {pendingDelete.error ? (
                <div className="alert alert-danger small">{pendingDelete.error}</div>
              ) : null}
            </DeleteSummary>
          }
          onConfirm={() =>
            remove.mutate({
              key: pendingDelete.key,
              name: pendingDelete.name,
              force: Boolean(pendingDelete.blockedBy?.length),
            })
          }
          onClose={() => setPendingDelete(null)}
        />
      ) : null}
    </>
  )
}
