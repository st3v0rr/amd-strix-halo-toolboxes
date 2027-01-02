import { formatContext } from './format.js'

/** A preset as a name, or as the catalog describes it: `{name, context}`. */
const asPreset = (p) => (typeof p === 'string' ? { name: p, context: null } : p)

const describe = (p) => (p.context ? `${p.name} — context ${formatContext(p.context)}` : p.name)

/**
 * Choose a Loom package's preset. Several presets: a select, each with its
 * context size where it is known. One preset: a line naming it. None: nothing.
 *
 * @param {object} props
 * @param {string} props.id
 * @param {(string | {name: string, context?: number|null})[]} props.presets
 * @param {string} props.value
 * @param {(name: string) => void} props.onChange
 * @param {import('react').ReactNode} [props.hint]
 */
export function PresetSelect({ id, presets, value, onChange, hint }) {
  const list = (presets ?? []).map(asPreset)
  if (list.length === 0) return null
  if (list.length === 1) {
    return (
      <p className="small">
        Preset <code>{list[0].name}</code>
        {list[0].context ? `, context ${formatContext(list[0].context)}` : ''}.
      </p>
    )
  }
  return (
    <div className="field">
      <label htmlFor={id}>Preset</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
        {list.map((p) => (
          <option key={p.name} value={p.name}>
            {describe(p)}
          </option>
        ))}
      </select>
      {hint ? <span className="hint">{hint}</span> : null}
    </div>
  )
}
