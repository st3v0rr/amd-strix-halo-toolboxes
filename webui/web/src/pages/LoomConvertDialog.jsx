import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { get, post, qs } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { ModelPicker } from '../components/ModelPicker.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes } from '../components/format.js'

const MODE = {
  copy: { badge: 'badge-ok', label: 'Gleiches Layout', text: 'Jeder Tensor hat denselben Namen, dieselbe Form und denselben Typ wie in der Vorlage. Die Gewichte werden unverändert übernommen — verlustfrei.' },
  requantize: { badge: 'badge-warn', label: 'Andere Typen', text: 'Gleiche Tensoren, aber andere Quantisierung. Die Quelle wird mit einer Importance-Matrix in die Typen der Vorlage quantisiert.' },
  incompatible: { badge: 'badge-danger', label: 'Passt nicht', text: 'Die Quelle hat andere Tensoren als die Vorlage — meist ein anderes Basismodell.' },
}

/**
 * Make a Loom package from a GGUF of one's own, with a loom-fun package for
 * the same base model as template. A check reads only headers and says
 * whether it works and how, before the job is started.
 */
export function LoomConvertDialog({ onClose }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [source, setSource] = useState('')
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [repo, setRepo] = useState(null)
  const [preset, setPreset] = useState('')
  const [name, setName] = useState('')
  const [verify, setVerify] = useState(true)
  const [analysis, setAnalysis] = useState(null)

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
    if (pkg) setPreset(pkg.presets.length === 1 ? '' : (pkg.presets[0]?.name ?? ''))
  }, [pkg])
  useEffect(() => setAnalysis(null), [source, repo, preset])

  const body = () => ({ repo, source, ...(preset ? { preset } : {}) })
  const check = useMutation({
    mutationFn: () => post('/models/loom/convert/check', body()),
    onSuccess: (data) => setAnalysis(data.analysis),
    onError: (err) => toast.error(err),
  })
  const convert = useMutation({
    mutationFn: () => post('/models/loom/convert', { ...body(), name, verify }),
    onSuccess: () => {
      toast.success('Umwandlung läuft — der Fortschritt steht in der Liste.')
      queryClient.invalidateQueries({ queryKey: ['jobs', 'loom-convert'] })
      onClose()
    },
    onError: (err) => toast.error(err),
  })

  const mode = analysis ? MODE[analysis.mode] : null
  return (
    <Modal
      title="Eigene GGUF als Loom-Paket"
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={convert.isPending}>
            Abbrechen
          </button>
          <button type="button" className="btn" disabled={!source || !pkg || check.isPending} onClick={() => check.mutate()}>
            {check.isPending ? 'Prüft …' : 'Prüfen'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!analysis || analysis.mode === 'incompatible' || !name || convert.isPending}
            onClick={() => convert.mutate()}
          >
            {convert.isPending ? 'Startet …' : 'Umwandeln'}
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="small faint">
          Loom-Programme sind für die Tensor-Typen einer bestimmten GGUF erzeugt, finden die Tensoren aber über ihre
          Namen. Eine Variante desselben Modells — feinjustiert, abliteriert — läuft deshalb mit den Programmen eines
          Pakets für das Basismodell, wenn ihre Gewichte im Layout dieses Pakets geschrieben werden.
        </p>

        <div className="field">
          <label>Quelle (eigene GGUF)</label>
          <ModelPicker
            value={source}
            onChange={(path) => {
              setSource(path)
              setName(path.split('/')[0].replace(/-GGUF$/i, '').replace(/[^A-Za-z0-9._-]/g, '-'))
            }}
          />
          {source ? <p className="small mono faint">{source}</p> : null}
        </div>

        <div className="field">
          <label>Vorlage (Loom-Paket für dasselbe Basismodell)</label>
          <div className="row">
            <input
              className="grow"
              type="search"
              placeholder="Suchen, z. B. qwen3.8"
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
          <div className="picker" style={{ maxHeight: 200 }}>
            {(catalog.data?.packages ?? []).map((p) => (
              <button
                type="button"
                key={p.repo}
                className={`picker-item${p.repo === repo ? ' selected' : ''}`}
                onClick={() => setRepo(p.repo)}
              >
                <span className="grow truncate mono">{p.repo.replace(/^loom-fun\//, '')}</span>
              </button>
            ))}
          </div>
          {pkg ? (
            <span className="hint">
              {pkg.title}
              {pkg.baseModel ? ` — gebaut für ${pkg.baseModel}` : ''}
            </span>
          ) : null}
        </div>

        {pkg && pkg.presets.length > 1 ? (
          <div className="field">
            <label htmlFor="convert-preset">Preset</label>
            <select id="convert-preset" value={preset} onChange={(e) => setPreset(e.target.value)}>
              {pkg.presets.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        {analysis ? (
          <div className="card stack-sm">
            <div className="row">
              <span className={`badge ${mode.badge}`}>{mode.label}</span>
              <span className="small faint">
                {analysis.template.files} Datei(en), {formatBytes(analysis.template.bytes)} im Layout von {analysis.template.repo}
              </span>
            </div>
            <p className="small">{mode.text}</p>
            {analysis.mode === 'requantize' ? (
              <p className="small">
                {analysis.mismatched} Tensoren:{' '}
                {Object.entries(analysis.typeChanges)
                  .map(([k, n]) => `${n}× ${k}`)
                  .join(', ')}
                . Quelle {analysis.sourceBits?.toFixed(1)} Bit/Gewicht, Ziel {analysis.targetBits?.toFixed(1)}.
              </p>
            ) : null}
            {analysis.mode === 'incompatible' ? (
              <p className="small mono">
                {analysis.missingCount ? `${analysis.missingCount} Tensoren fehlen, z. B. ${analysis.missing.slice(0, 3).join(', ')}` : analysis.shape.slice(0, 3).join('; ')}
              </p>
            ) : null}
            {analysis.warnings.map((w) => (
              <div key={w} className="alert alert-warn small">
                {w}
              </div>
            ))}
          </div>
        ) : null}

        {analysis && analysis.mode !== 'incompatible' ? (
          <>
            <div className="field">
              <label htmlFor="convert-name">Verzeichnis</label>
              <input id="convert-name" type="text" value={name} onChange={(e) => setName(e.target.value)} />
              <span className="hint">
                Unter <code>loom/{name || '…'}</code>.
              </span>
            </div>
            <label className="row small">
              <input type="checkbox" style={{ width: 'auto' }} checked={verify} onChange={(e) => setVerify(e.target.checked)} />
              Qualität prüfen (KL-Divergenz gegen die Quelle). Dafür muss das Modell ({formatBytes(analysis.sourceBytes)}) in den
              freien Speicher passen — laufende Server vorher stoppen.
            </label>
          </>
        ) : null}
      </div>
    </Modal>
  )
}
