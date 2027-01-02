import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { IMAGE_REPO } from '../../../shared/constants.js'
import { del, get, qs } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, plural } from '../components/format.js'
import { QueryState } from '../components/ui.jsx'
import { LoomConvertDialog } from './LoomConvertDialog.jsx'
import { LoomFetchDialog } from './LoomFetchDialog.jsx'
import { ModelDownloadQueue } from './ModelDownloadQueue.jsx'
import { StartServerDialog } from './StartServerDialog.jsx'
import { DeleteSummary } from './models/DeleteSummary.jsx'
import { DiskSummary } from './models/DiskSummary.jsx'

/**
 * The Loom packages in the model tree, as the llama.cpp page shows the GGUFs.
 *
 * A package (model.json, the Loom programs, parameter/*.gguf) is installed by
 * a download job — its large files through hf download into the GGUF tree,
 * hard-linked into the package — and deleted here as a whole. The GGUFs it
 * shares with the tree stay there.
 */
export function LoomModels() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [fetching, setFetching] = useState(false)
  const [converting, setConverting] = useState(false)
  const [startFrom, setStartFrom] = useState(null)
  const [pendingDelete, setPendingDelete] = useState(null)

  const packages = useQuery({
    queryKey: ['loom-packages'],
    queryFn: () => get('/models/loom'),
  })
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => get('/servers'),
  })
  // Only for the free space: the packages live on the same disk as the GGUFs.
  const models = useQuery({
    queryKey: ['models'],
    queryFn: () => get('/models'),
  })

  // The package list is read fresh on every request, so a rescan is a refetch.
  const rescan = useMutation({
    mutationFn: async () => {
      const result = await packages.refetch({ throwOnError: true })
      models.refetch()
      return result
    },
    onSuccess: () => toast.success('Model directory rescanned.'),
    onError: (err) => toast.error(err),
  })

  const remove = useMutation({
    mutationFn: (path) => del(`/models/loom${qs({ path })}`),
    onSuccess: (result) => {
      toast.success(`Package “${result.removed}” deleted.`)
      setPendingDelete(null)
      queryClient.invalidateQueries({ queryKey: ['loom-packages'] })
      queryClient.invalidateQueries({ queryKey: ['models'] })
    },
    onError: (err) => setPendingDelete((p) => (p ? { ...p, error: err.message } : p)),
  })

  const usedBy = (path) =>
    (servers.data?.servers ?? [])
      .filter((s) => s.engine === 'loom' && s.modelPath === path)
      .map((s) => s.name)
  const list = packages.data?.packages ?? []

  return (
    <>
      <PageHead
        title="Loom packages"
        description={
          packages.data ? (
            <>
              Packages for AMD’s Loom that a Loom server runs, in <code>{packages.data.modelsDir}</code>.
            </>
          ) : (
            'Packages for AMD’s Loom that a Loom server runs, in the model directory.'
          )
        }
      >
        <button className="btn" type="button" onClick={() => rescan.mutate()} disabled={rescan.isPending}>
          {rescan.isPending ? 'Rescanning…' : 'Rescan'}
        </button>
        <button className="btn" type="button" onClick={() => setConverting(true)}>
          Convert GGUF
        </button>
        <button className="btn btn-primary" type="button" onClick={() => setFetching(true)}>
          Download package
        </button>
      </PageHead>

      {packages.data ? (
        <DiskSummary
          disk={models.data?.disk}
          entries={plural(list.length, 'package')}
          totalBytes={list.reduce((sum, p) => sum + (p.sizeBytes ?? 0), 0)}
        />
      ) : null}

      <p className="small faint">
        A Loom package holds programs generated for exactly one model, plus that model’s GGUF file. Its large
        files go into the normal model tree and are linked into the package — a GGUF that is already there is
        not downloaded again. A package is started as a server with the Loom engine.
      </p>

      <ModelDownloadQueue
        type="loom-convert"
        invalidate={['loom-packages']}
        resumePath={(id) => `/models/loom/convert/${id}/resume`}
      />
      <ModelDownloadQueue
        type="loom-fetch"
        invalidate={['loom-packages']}
        resumePath={(id) => `/models/loom/fetch/${id}/resume`}
      />

      <QueryState
        query={packages}
        isEmpty={(d) => (d.packages ?? []).length === 0}
        empty="No packages yet. Use “Download package” to get one."
      >
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Package</th>
                <th>Model</th>
                <th>Preset</th>
                <th className="num">Size</th>
                <th>Used by</th>
                <th className="actions" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {list.map((pkg) => {
                const users = usedBy(pkg.path)
                return (
                  <tr key={pkg.path}>
                    <td>
                      <strong>{pkg.title}</strong>
                      <span className="cell-path small faint mono" title={pkg.path}>
                        {pkg.path}
                      </span>
                    </td>
                    <td className="small mono">{pkg.id}</td>
                    <td className="small">{pkg.presets.join(', ')}</td>
                    <td className="num">{formatBytes(pkg.sizeBytes)}</td>
                    <td className="small">
                      {users.length ? (
                        <div className="stack-xs">
                          {users.map((name) => (
                            <Link key={name} to={`/servers/${encodeURIComponent(name)}`}>
                              {name}
                            </Link>
                          ))}
                        </div>
                      ) : (
                        <span className="faint">–</span>
                      )}
                    </td>
                    <td className="actions">
                      <div className="row-end">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            setStartFrom({
                              engine: 'loom',
                              image: `${IMAGE_REPO}:loom`,
                              modelPath: pkg.path,
                              loomPreset: pkg.presets.length === 1 ? '' : pkg.presets[0],
                              name: pkg.path.split('/').pop().slice(0, 63),
                            })
                          }
                        >
                          Start server
                        </button>
                        {users.length ? <span className="small faint">In use</span> : null}
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          disabled={users.length > 0}
                          onClick={() => setPendingDelete(pkg)}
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

      {fetching ? <LoomFetchDialog onClose={() => setFetching(false)} /> : null}
      {converting ? <LoomConvertDialog onClose={() => setConverting(false)} /> : null}
      {startFrom ? <StartServerDialog initial={startFrom} onClose={() => setStartFrom(null)} /> : null}
      {pendingDelete ? (
        <ConfirmDialog
          title="Delete package"
          message={
            <DeleteSummary name={pendingDelete.path} bytes={pendingDelete.sizeBytes ?? undefined}>
              <p className="small muted">GGUF files the package shares with the model tree stay there.</p>
              {pendingDelete.error ? (
                <div className="alert alert-danger small">{pendingDelete.error}</div>
              ) : null}
            </DeleteSummary>
          }
          confirmLabel="Delete"
          busyLabel="Deleting…"
          danger
          busy={remove.isPending}
          onConfirm={() => remove.mutate(pendingDelete.path)}
          onClose={() => setPendingDelete(null)}
        />
      ) : null}
    </>
  )
}
