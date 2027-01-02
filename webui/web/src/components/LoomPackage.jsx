import { useId } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { get } from '../api/client.js'
import { PresetSelect } from './PresetSelect.jsx'
import { formatBytes } from './format.js'
import { QueryState } from './ui.jsx'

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
  const labelId = useId()
  return (
    <div className="field" role="group" aria-labelledby={labelId}>
      <span id={labelId} className="small muted">
        Engine
      </span>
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
          AMD’s Loom, with programs generated for exactly one model. For Qwen4 much faster than llama.cpp;
          chat, images, tool calls and thinking work, <code>stop</code>, JSON schema and the Anthropic API do
          not. Needs a Loom package in the model directory.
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
  const packages = useQuery({
    queryKey: ['loom-packages'],
    queryFn: () => get('/models/loom'),
  })

  return (
    <QueryState
      query={packages}
      isEmpty={(d) => (d.packages ?? []).length === 0}
      empty={
        <>
          No packages yet. Use “Download package” on the <Link to="/loom-models">Loom packages</Link> page to
          get one.
        </>
      }
    >
      {(data) => {
        const all = data.packages
        const selected = all.find((p) => p.path === value)
        return (
          <div className="stack-sm">
            <div className="picker">
              {all.map((pkg) => (
                <button
                  type="button"
                  key={pkg.path}
                  className={`picker-item${pkg.path === value ? ' selected' : ''}`}
                  aria-pressed={pkg.path === value}
                  onClick={() =>
                    onChange({
                      modelPath: pkg.path,
                      loomPreset: pkg.presets.length === 1 ? '' : pkg.presets[0],
                    })
                  }
                  title={pkg.path}
                >
                  <span className="grow truncate">
                    <strong>{pkg.title}</strong>
                    <br />
                    <span className="mono">{pkg.path}</span>
                  </span>
                  <span className="right nowrap small">{formatBytes(pkg.sizeBytes)}</span>
                </button>
              ))}
            </div>
            {selected && selected.presets.length > 1 ? (
              <PresetSelect
                id="loom-preset"
                presets={selected.presets}
                value={preset}
                onChange={(name) => onChange({ loomPreset: name })}
              />
            ) : null}
          </div>
        )
      }}
    </QueryState>
  )
}
