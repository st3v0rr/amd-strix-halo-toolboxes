import { useQuery } from '@tanstack/react-query'

import { get } from '../api/client.js'
import { formatBytes } from './format.js'

/** The engines a server can run, as the dialogs offer them. */
export const ENGINES = [
  { id: 'llama', label: 'llama.cpp' },
  { id: 'loom', label: 'Loom' },
]

/**
 * Switch between llama.cpp and Loom. Loom serves a Loom package (model-specific
 * GPU programs plus a GGUF) instead of a bare GGUF; for Qwen4 it is much faster.
 */
export function EngineSwitch({ value, onChange }) {
  return (
    <div className="field">
      <label>Engine</label>
      <div className="row">
        {ENGINES.map((engine) => (
          <button
            key={engine.id}
            type="button"
            className={`btn btn-sm${value === engine.id ? ' btn-primary' : ''}`}
            aria-pressed={value === engine.id}
            onClick={() => onChange(engine.id)}
          >
            {engine.label}
          </button>
        ))}
      </div>
      {value === 'loom' ? (
        <span className="hint">
          AMDs Loom mit Programmen, die für genau ein Modell erzeugt sind. Für Qwen4 deutlich schneller als
          llama.cpp; Chat, Bilder, Tool-Calls und Thinking gehen, <code>stop</code>, JSON-Schema und die
          Anthropic-API nicht. Es braucht ein Loom-Paket im Modellverzeichnis.
        </span>
      ) : null}
    </div>
  )
}

/**
 * Pick a Loom package from the model tree, and its preset when it has several.
 *
 * @param {object} props
 * @param {string} props.value package path, relative to the model tree
 * @param {string} props.preset
 * @param {(patch: {modelPath?: string, loomPreset?: string}) => void} props.onChange
 */
export function LoomPackagePicker({ value, preset, onChange }) {
  const packages = useQuery({ queryKey: ['loom-packages'], queryFn: () => get('/models/loom') })

  if (packages.isLoading) return <div className="empty small">Loom-Pakete werden gesucht …</div>
  if (packages.isError) return <div className="alert alert-danger small">{packages.error.message}</div>

  const all = packages.data?.packages ?? []
  if (all.length === 0) {
    return (
      <div className="empty small">
        Unter <code>{packages.data?.modelsDir}</code> liegt kein Loom-Paket. Pakete installiert{' '}
        <code>loom-fetch</code>, siehe toolboxes_loom/README.md.
      </div>
    )
  }

  const selected = all.find((p) => p.path === value)
  return (
    <div className="stack-sm">
      <div className="picker">
        {all.map((pkg) => (
          <button
            type="button"
            key={pkg.path}
            className={`picker-item${pkg.path === value ? ' selected' : ''}`}
            onClick={() => onChange({ modelPath: pkg.path, loomPreset: pkg.presets.length === 1 ? '' : pkg.presets[0] })}
            title={pkg.path}
          >
            <span className="grow truncate">
              <span className="mono">{pkg.path}</span>
              <br />
              <strong>{pkg.title}</strong> <span className="faint small">{pkg.id}</span>
            </span>
            <span className="right nowrap small">{pkg.sizeBytes != null ? formatBytes(pkg.sizeBytes) : '–'}</span>
          </button>
        ))}
      </div>
      {selected && selected.presets.length > 1 ? (
        <div className="field">
          <label htmlFor="loom-preset">Preset</label>
          <select id="loom-preset" value={preset} onChange={(e) => onChange({ loomPreset: e.target.value })}>
            {selected.presets.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      ) : null}
    </div>
  )
}
