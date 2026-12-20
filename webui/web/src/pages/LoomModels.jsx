import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { IMAGE_REPO } from '../../../shared/constants.js'
import { del, get, qs } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes } from '../components/format.js'
import { LoomConvertDialog } from './LoomConvertDialog.jsx'
import { LoomFetchDialog } from './LoomFetchDialog.jsx'
import { ModelDownloadQueue } from './ModelDownloadQueue.jsx'
import { StartServerDialog } from './StartServerDialog.jsx'

/**
 * The Loom packages in the model tree, as the llama.cpp page shows the GGUFs.
 *
 * A package (model.json, the Loom programs, parameter/*.gguf) is installed by
 * a fetch job — its large files through hf download into the GGUF tree,
 * hard-linked into the package — and removed here as a whole. The GGUFs it
 * shares with the tree stay there.
 */
export function LoomModels() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [fetching, setFetching] = useState(false)
  const [converting, setConverting] = useState(false)
  const [startFrom, setStartFrom] = useState(null)
  const [pendingDelete, setPendingDelete] = useState(null)

  const packages = useQuery({ queryKey: ['loom-packages'], queryFn: () => get('/models/loom') })
  const servers = useQuery({ queryKey: ['servers'], queryFn: () => get('/servers') })

  const remove = useMutation({
    mutationFn: (path) => del(`/models/loom${qs({ path })}`),
    onSuccess: (result) => {
      toast.success(`${result.removed} gelöscht.`)
      setPendingDelete(null)
      queryClient.invalidateQueries({ queryKey: ['loom-packages'] })
      queryClient.invalidateQueries({ queryKey: ['models'] })
    },
    onError: (err) => toast.error(err),
  })

  const usedBy = (path) =>
    (servers.data?.servers ?? []).filter((s) => s.engine === 'loom' && s.modelPath === path).map((s) => s.name)
  const list = packages.data?.packages ?? []

  return (
    <>
      <PageHead
        title="Loom-Pakete"
        description={
          packages.data
            ? `Pakete für AMDs Loom in ${packages.data.modelsDir}`
            : 'Pakete für AMDs Loom im Modellverzeichnis.'
        }
      >
        <button className="btn" type="button" onClick={() => setConverting(true)}>
          Eigene GGUF umwandeln
        </button>
        <button className="btn btn-primary" type="button" onClick={() => setFetching(true)}>
          Paket holen
        </button>
      </PageHead>

      <p className="small faint">
        Ein Loom-Paket enthält Programme, die für genau ein Modell erzeugt sind, und dessen GGUF-Datei. Die
        großen Dateien landen beim Holen im normalen Modellbaum und werden ins Paket verlinkt — eine GGUF, die
        schon da ist, wird nicht noch einmal geladen. Gestartet wird ein Paket als Server mit der Engine Loom.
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

      {packages.isError ? <div className="alert alert-danger">{packages.error.message}</div> : null}

      <div className="card table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Paket</th>
              <th>Modell</th>
              <th>Preset</th>
              <th className="right">Größe</th>
              <th>Benutzt von</th>
              <th aria-label="Aktionen" />
            </tr>
          </thead>
          <tbody>
            {list.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty small">
                  {packages.isLoading ? 'Wird gesucht …' : 'Noch kein Loom-Paket installiert. „Paket holen“ zeigt, was es gibt.'}
                </td>
              </tr>
            ) : (
              list.map((pkg) => {
                const users = usedBy(pkg.path)
                return (
                  <tr key={pkg.path}>
                    <td className="mono small">{pkg.path}</td>
                    <td>
                      <strong>{pkg.title}</strong>
                      <br />
                      <span className="small faint">{pkg.id}</span>
                    </td>
                    <td className="small">{pkg.presets.join(', ')}</td>
                    <td className="right nowrap small">{pkg.sizeBytes != null ? formatBytes(pkg.sizeBytes) : '–'}</td>
                    <td className="small">
                      {users.length
                        ? users.map((name) => (
                            <div key={name}>
                              <Link to={`/servers/${encodeURIComponent(name)}`}>{name}</Link>
                            </div>
                          ))
                        : '–'}
                    </td>
                    <td className="right nowrap">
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
                        Server starten
                      </button>{' '}
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        disabled={users.length > 0}
                        title={users.length ? 'Wird von einem Server benutzt' : undefined}
                        onClick={() => setPendingDelete(pkg)}
                      >
                        Löschen
                      </button>
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>

      {fetching ? <LoomFetchDialog onClose={() => setFetching(false)} /> : null}
      {converting ? <LoomConvertDialog onClose={() => setConverting(false)} /> : null}
      {startFrom ? <StartServerDialog initial={startFrom} onClose={() => setStartFrom(null)} /> : null}
      {pendingDelete ? (
        <ConfirmDialog
          title="Loom-Paket löschen?"
          message={`${pendingDelete.path} wird gelöscht. GGUF-Dateien, die das Paket mit dem Modellbaum teilt, bleiben dort erhalten.`}
          confirmLabel={remove.isPending ? 'Löscht …' : 'Löschen'}
          danger
          busy={remove.isPending}
          onConfirm={() => remove.mutate(pendingDelete.path)}
          onClose={() => setPendingDelete(null)}
        />
      ) : null}
    </>
  )
}
