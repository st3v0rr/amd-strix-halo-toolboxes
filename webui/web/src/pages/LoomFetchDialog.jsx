import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { post } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatContext } from '../components/format.js'
import { LoomCatalogPicker, useLoomPackageInfo } from './models/LoomCatalogPicker.jsx'
import { PresetSelect } from '../components/PresetSelect.jsx'
import { defaultPackageName } from './models/packageName.js'

const nameFor = (repo) => defaultPackageName(repo.split('/').pop())

/**
 * Pick a Loom package from loom-fun's catalog and download it.
 *
 * The list comes from Hugging Face (packages tagged for the Strix Halo); a
 * package shows its presets with their context size and the throughput its
 * card measured against llama.cpp before anything is downloaded.
 */
export function LoomFetchDialog({ onClose }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [repo, setRepo] = useState(null)
  const [preset, setPreset] = useState('')
  const [name, setName] = useState('')

  const info = useLoomPackageInfo(repo)
  const pkg = info.data?.package

  useEffect(() => {
    if (!pkg) return
    setPreset(pkg.presets.length === 1 ? '' : (pkg.presets[0]?.name ?? ''))
  }, [pkg])

  const fetchPkg = useMutation({
    mutationFn: (body) => post('/models/loom/fetch', body),
    onSuccess: () => {
      toast.success('Download started — progress is shown under “Downloads”.')
      queryClient.invalidateQueries({ queryKey: ['jobs', 'loom-fetch'] })
      onClose()
    },
  })

  function submit() {
    const body = { repo }
    if (preset) body.preset = preset
    if (name && name !== nameFor(repo)) body.name = name
    fetchPkg.mutate(body)
  }

  const chosen =
    pkg?.presets.find((p) => p.name === preset) ?? (pkg?.presets.length === 1 ? pkg.presets[0] : null)

  return (
    <Modal
      title="Download package"
      wide
      onClose={fetchPkg.isPending ? () => {} : onClose}
      footer={
        <>
          <span className="grow small faint">
            {pkg
              ? [
                  pkg.title,
                  chosen?.name ? `preset ${chosen.name}` : null,
                  chosen?.context ? `context ${formatContext(chosen.context)}` : null,
                ]
                  .filter(Boolean)
                  .join(', ')
              : 'Nothing selected'}
          </span>
          <button type="button" className="btn" onClick={onClose} disabled={fetchPkg.isPending}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!pkg || !pkg.text || fetchPkg.isPending}
            onClick={submit}
          >
            {fetchPkg.isPending ? 'Starting…' : 'Download'}
          </button>
        </>
      }
    >
      <div className="stack">
        <LoomCatalogPicker
          value={repo}
          onChange={(next) => {
            setRepo(next)
            setName(nameFor(next))
            fetchPkg.reset()
          }}
        />

        {repo && info.isLoading ? <div className="empty small">Reading the package…</div> : null}
        {info.isError ? <div className="alert alert-danger small">{info.error.message}</div> : null}
        {pkg ? (
          <div className="stack-sm">
            <div>
              <strong>{pkg.title}</strong> <span className="small faint mono">{pkg.id}</span>
              {pkg.baseModel ? <div className="small faint">GGUF from {pkg.baseModel}</div> : null}
            </div>
            {!pkg.text ? (
              <div className="alert alert-danger small">
                Not a text model ({pkg.kinds.join(', ')}) — a Loom server here serves text models only.
              </div>
            ) : null}
            <PresetSelect
              id="loom-fetch-preset"
              presets={pkg.presets}
              value={preset}
              onChange={setPreset}
              hint="More context needs more memory; the package keeps only the chosen preset."
            />
            {pkg.performance.length ? (
              <div className="table-wrap">
                <table className="table small">
                  <thead>
                    <tr>
                      <th>Measured by the package (Strix Halo)</th>
                      <th className="num">Loom</th>
                      <th className="num">vs. llama.cpp</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pkg.performance.slice(0, 8).map((r) => (
                      <tr key={r.metric}>
                        <td>{r.metric}</td>
                        <td className="num">{r.value}</td>
                        <td className="num faint">{r.margin}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <span className="hint">
                  The figures come from the package itself, mostly against llama.cpp without tuning of its
                  own; against a tuned llama.cpp the gap is smaller.
                </span>
              </div>
            ) : null}
            <div className="field">
              <label htmlFor="loom-fetch-name">Directory</label>
              <input
                id="loom-fetch-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <span className="hint">
                Below <code>loom/{name || '…'}</code> in the model directory.
              </span>
            </div>
          </div>
        ) : null}

        {fetchPkg.isError ? <div className="alert alert-danger small">{fetchPkg.error.message}</div> : null}
      </div>
    </Modal>
  )
}
