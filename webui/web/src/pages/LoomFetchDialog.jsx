import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { get, post, qs } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'

/** The directory name a package gets by default: the repository without "-loom". */
const defaultName = (repo) => repo.split('/').pop().replace(/-loom$/i, '').replace(/[^A-Za-z0-9._-]/g, '-')

const formatContext = (n) => (n >= 1048576 ? `${n / 1048576}M` : n >= 1024 ? `${Math.round(n / 1024)}k` : String(n))

/**
 * Pick a Loom package from loom-fun's catalog and fetch it.
 *
 * The list comes from Hugging Face (packages tagged for the Strix Halo); a
 * package shows its presets with their context size and the throughput its
 * card measured against llama.cpp before anything is downloaded.
 */
export function LoomFetchDialog({ onClose }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [repo, setRepo] = useState(null)
  const [preset, setPreset] = useState('')
  const [name, setName] = useState('')

  const catalog = useQuery({
    queryKey: ['loom-catalog', search],
    queryFn: () => get(`/models/loom/catalog${qs({ q: search })}`),
    staleTime: 5 * 60_000,
  })
  const info = useQuery({
    queryKey: ['loom-info', repo],
    queryFn: () => get(`/models/loom/info${qs({ repo })}`),
    enabled: Boolean(repo),
    staleTime: 10 * 60_000,
  })
  const pkg = info.data?.package

  useEffect(() => {
    if (!pkg) return
    setPreset(pkg.presets.length === 1 ? '' : (pkg.presets[0]?.name ?? ''))
  }, [pkg])

  const fetchPkg = useMutation({
    mutationFn: (body) => post('/models/loom/fetch', body),
    onSuccess: () => {
      toast.success('Paket wird geholt — der Fortschritt steht in der Liste.')
      queryClient.invalidateQueries({ queryKey: ['jobs', 'loom-fetch'] })
      onClose()
    },
    onError: (err) => toast.error(err),
  })

  function submit(event) {
    event.preventDefault()
    const body = { repo }
    if (preset) body.preset = preset
    if (name && name !== defaultName(repo)) body.name = name
    fetchPkg.mutate(body)
  }

  const packages = catalog.data?.packages ?? []

  return (
    <Modal
      title="Loom-Paket holen"
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={fetchPkg.isPending}>
            Abbrechen
          </button>
          <button
            type="submit"
            form="loom-fetch-form"
            className="btn btn-primary"
            disabled={!pkg || !pkg.text || fetchPkg.isPending}
          >
            {fetchPkg.isPending ? 'Prüft …' : 'Holen'}
          </button>
        </>
      }
    >
      <form id="loom-fetch-form" className="stack" onSubmit={submit}>
        <div className="row">
          <input
            className="grow"
            type="search"
            placeholder="Suchen, z. B. qwen4"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                setSearch(query.trim())
              }
            }}
          />
          <button type="button" className="btn" onClick={() => setSearch(query.trim())}>
            Suchen
          </button>
        </div>

        {catalog.isError ? <div className="alert alert-danger small">{catalog.error.message}</div> : null}
        <div className="picker" style={{ maxHeight: 260 }}>
          {catalog.isLoading ? (
            <div className="empty small">Hugging Face wird gefragt …</div>
          ) : packages.length === 0 ? (
            <div className="empty small">Kein Paket gefunden.</div>
          ) : (
            packages.map((p) => (
              <button
                type="button"
                key={p.repo}
                className={`picker-item${p.repo === repo ? ' selected' : ''}`}
                onClick={() => {
                  setRepo(p.repo)
                  setName(defaultName(p.repo))
                }}
              >
                <span className="grow truncate mono">{p.repo.replace(/^loom-fun\//, '')}</span>
                <span className="right nowrap small">
                  {p.vision ? <span className="badge badge-info">Bild</span> : null}{' '}
                  <span className="faint">{p.downloads.toLocaleString('de-DE')} Downloads</span>
                </span>
              </button>
            ))
          )}
        </div>

        {repo && info.isLoading ? <div className="empty small">Paket wird gelesen …</div> : null}
        {info.isError ? <div className="alert alert-danger small">{info.error.message}</div> : null}
        {pkg ? (
          <div className="stack-sm">
            <div>
              <strong>{pkg.title}</strong> <span className="small faint">{pkg.id}</span>
              {pkg.baseModel ? <div className="small faint">GGUF aus {pkg.baseModel}</div> : null}
            </div>
            {!pkg.text ? (
              <div className="alert alert-danger small">
                Kein Textmodell ({pkg.kinds.join(', ')}) — ein Loom-Server hier bedient nur Textmodelle.
              </div>
            ) : null}
            {pkg.presets.length > 1 ? (
              <div className="field">
                <label htmlFor="loom-fetch-preset">Preset</label>
                <select id="loom-fetch-preset" value={preset} onChange={(e) => setPreset(e.target.value)}>
                  {pkg.presets.map((p) => (
                    <option key={p.name} value={p.name}>
                      {p.name}
                      {p.context ? ` — Kontext ${formatContext(p.context)}` : ''}
                    </option>
                  ))}
                </select>
                <span className="hint">Mehr Kontext braucht mehr Speicher; das Paket behält nur das gewählte Preset.</span>
              </div>
            ) : pkg.presets[0]?.context ? (
              <p className="small">
                Preset <code>{pkg.presets[0].name}</code>, Kontext {formatContext(pkg.presets[0].context)}
              </p>
            ) : null}
            {pkg.performance.length ? (
              <table className="table small">
                <thead>
                  <tr>
                    <th>Messung des Pakets (Strix Halo)</th>
                    <th className="right">Loom</th>
                    <th className="right">gegen llama.cpp</th>
                  </tr>
                </thead>
                <tbody>
                  {pkg.performance.slice(0, 8).map((r) => (
                    <tr key={r.metric}>
                      <td>{r.metric}</td>
                      <td className="right nowrap">{r.value}</td>
                      <td className="right nowrap faint">{r.margin}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
            <p className="hint">
              Die Vergleichswerte stammen vom Paket selbst und meist gegen llama.cpp ohne eigenes Tuning; gegen ein
              getuntes llama.cpp ist der Abstand kleiner.
            </p>
            <div className="field">
              <label htmlFor="loom-fetch-name">Verzeichnis</label>
              <input id="loom-fetch-name" type="text" value={name} onChange={(e) => setName(e.target.value)} />
              <span className="hint">
                Unter <code>loom/{name || '…'}</code> im Modellverzeichnis.
              </span>
            </div>
          </div>
        ) : null}
      </form>
    </Modal>
  )
}
