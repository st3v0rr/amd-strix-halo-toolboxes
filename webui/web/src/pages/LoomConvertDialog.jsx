import { useEffect, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { post } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { ModelPicker } from '../components/ModelPicker.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, formatNumber, plural } from '../components/format.js'
import { CheckboxField } from '../components/ui.jsx'
import { LoomCatalogPicker, useLoomPackageInfo } from './models/LoomCatalogPicker.jsx'
import { PresetSelect } from '../components/PresetSelect.jsx'
import { defaultPackageName } from './models/packageName.js'

const MODE = {
  copy: {
    badge: 'badge-ok',
    label: 'Same layout',
    text: 'Every tensor has the same name, shape and type as in the template. The weights are taken over unchanged — lossless.',
  },
  requantize: {
    badge: 'badge-warn',
    label: 'Other types',
    text: 'The same tensors, but a different quantisation. The source is quantised to the template’s types with an importance matrix.',
  },
  incompatible: {
    badge: 'badge-danger',
    label: 'Does not fit',
    text: 'The source has other tensors than the template — usually a different base model.',
  },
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
  const [repo, setRepo] = useState(null)
  const [preset, setPreset] = useState('')
  const [name, setName] = useState('')
  const [verify, setVerify] = useState(true)
  const [analysis, setAnalysis] = useState(null)

  const info = useLoomPackageInfo(repo)
  const pkg = info.data?.package
  useEffect(() => {
    if (pkg) setPreset(pkg.presets.length === 1 ? '' : (pkg.presets[0]?.name ?? ''))
  }, [pkg])
  useEffect(() => setAnalysis(null), [source, repo, preset])

  const body = () => ({ repo, source, ...(preset ? { preset } : {}) })
  const check = useMutation({
    mutationFn: () => post('/models/loom/convert/check', body()),
    onSuccess: (data) => setAnalysis(data.analysis),
  })
  const convert = useMutation({
    mutationFn: () => post('/models/loom/convert', { ...body(), name, verify }),
    onSuccess: () => {
      toast.success('Conversion started — progress is shown under “Conversions”.')
      queryClient.invalidateQueries({ queryKey: ['jobs', 'loom-convert'] })
      onClose()
    },
  })

  const mode = analysis ? MODE[analysis.mode] : null
  const error = check.error ?? convert.error
  return (
    <Modal
      title="Convert GGUF"
      wide
      onClose={convert.isPending ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={convert.isPending}>
            Cancel
          </button>
          <button
            type="button"
            className="btn"
            disabled={!source || !pkg || check.isPending || convert.isPending}
            onClick={() => {
              convert.reset()
              check.mutate()
            }}
          >
            {check.isPending ? 'Checking…' : 'Check'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!analysis || analysis.mode === 'incompatible' || !name || convert.isPending}
            onClick={() => convert.mutate()}
          >
            {convert.isPending ? 'Starting…' : 'Convert'}
          </button>
        </>
      }
    >
      <div className="stack">
        <p className="small faint">
          Loom programs are generated for the tensor types of one particular GGUF, but find the tensors by
          their names. A variant of the same model — fine-tuned, abliterated — therefore runs with the
          programs of a package for the base model, once its weights are written in that package’s layout.
        </p>

        <div className="field" role="group" aria-labelledby="convert-source-label">
          <span id="convert-source-label" className="small muted">
            Source (a GGUF of one’s own)
          </span>
          <ModelPicker
            value={source}
            onChange={(path) => {
              setSource(path)
              setName(defaultPackageName(path.split('/')[0]))
            }}
          />
          {source ? <span className="hint mono">{source}</span> : null}
        </div>

        <div className="field" role="group" aria-labelledby="convert-template-label">
          <span id="convert-template-label" className="small muted">
            Template (a Loom package for the same base model)
          </span>
          <LoomCatalogPicker value={repo} onChange={setRepo} placeholder="Search, e.g. qwen3.8" compact />
          {repo && info.isLoading ? <span className="hint">Reading the package…</span> : null}
          {info.isError ? <div className="alert alert-danger small">{info.error.message}</div> : null}
          {pkg ? (
            <span className="hint">
              {pkg.title}
              {pkg.baseModel ? ` — built for ${pkg.baseModel}` : ''}
            </span>
          ) : null}
        </div>

        {pkg && pkg.presets.length > 1 ? (
          <PresetSelect id="convert-preset" presets={pkg.presets} value={preset} onChange={setPreset} />
        ) : null}

        {analysis ? (
          <div className="card stack-sm">
            <div className="row">
              <span className={`badge ${mode.badge}`}>{mode.label}</span>
              <span className="small faint">
                {plural(analysis.template.files, 'file')}, {formatBytes(analysis.template.bytes)} in the
                layout of {analysis.template.repo}
              </span>
            </div>
            <p className="small">{mode.text}</p>
            {analysis.mode === 'requantize' ? (
              <p className="small">
                {plural(analysis.mismatched, 'tensor')}:{' '}
                {Object.entries(analysis.typeChanges)
                  .map(([k, n]) => `${n}× ${k}`)
                  .join(', ')}
                . Source{' '}
                {formatNumber(analysis.sourceBits, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                })}{' '}
                bits/weight, target{' '}
                {formatNumber(analysis.targetBits, {
                  minimumFractionDigits: 1,
                  maximumFractionDigits: 1,
                })}
                .
              </p>
            ) : null}
            {analysis.mode === 'incompatible' ? (
              <p className="small mono">
                {analysis.missingCount
                  ? `${plural(analysis.missingCount, 'tensor')} missing, e.g. ${analysis.missing.slice(0, 3).join(', ')}`
                  : analysis.shape.slice(0, 3).join('; ')}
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
              <label htmlFor="convert-name">Directory</label>
              <input id="convert-name" type="text" value={name} onChange={(e) => setName(e.target.value)} />
              <span className="hint">
                Below <code>loom/{name || '…'}</code> in the model directory.
              </span>
            </div>
            <CheckboxField
              label="Check the quality (KL divergence against the source)"
              hint={`The model (${formatBytes(analysis.sourceBytes)}) has to fit into free memory for this — stop running servers first.`}
              checked={verify}
              onChange={setVerify}
            />
          </>
        ) : null}

        {error ? <div className="alert alert-danger small">{error.message}</div> : null}
      </div>
    </Modal>
  )
}
