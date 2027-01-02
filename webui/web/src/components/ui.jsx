/**
 * Small building blocks every page uses the same way. Before reaching for an
 * inline style or a hand-built variant of one of these, use or extend it.
 */
import { useId, useState } from 'react'

import { badgeClass, dotClass } from './status.js'
import { useToast } from './Toast.jsx'

/**
 * A card with a heading, optional one-line description and actions on the
 * right. Every titled card on every page is one of these.
 */
export function Section({ title, description, actions, children, className = '', id }) {
  return (
    <section className={`card stack ${className}`.trim()} id={id}>
      {title || actions ? (
        <div className="card-head">
          <div className="stack-xs">
            {title ? <h2>{title}</h2> : null}
            {description ? <p className="small muted">{description}</p> : null}
          </div>
          {actions ? <div className="row wrap">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  )
}

/**
 * Loading, error and empty for one query, always shown the same way:
 * error → red alert, loading → "Loading…", empty → a dashed box with one
 * sentence (ideally naming the button that fills it). Renders children only
 * once there is data.
 */
export function QueryState({ query, isEmpty, empty, loading = 'Loading…', children }) {
  if (query.isError && !query.data)
    return <div className="alert alert-danger">{query.error?.message ?? 'Failed to load.'}</div>
  if (query.data === undefined) return <div className="empty">{loading}</div>
  if (isEmpty?.(query.data)) return <div className="empty">{empty}</div>
  return typeof children === 'function' ? children(query.data) : children
}

/** A state from status.js as a badge: `<StateBadge state={containerState(s)} />`. */
export function StateBadge({ state, title }) {
  return (
    <span className={badgeClass(state.tone)} title={title}>
      {state.label}
    </span>
  )
}

/** The same state as a coloured dot, with its label for screen readers. */
export function StateDot({ state, title }) {
  return (
    <span className={dotClass(state.tone)} title={title ?? state.label} role="img" aria-label={state.label} />
  )
}

/** Copy a value; says whether it worked. */
export function CopyButton({ value, label = 'Copy', className = 'btn btn-sm', disabled }) {
  const toast = useToast()
  return (
    <button
      type="button"
      className={className}
      disabled={disabled || !value}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value)
          toast.success('Copied to the clipboard.')
        } catch {
          toast.error('Could not copy — select the text and copy it by hand.')
        }
      }}
    >
      {label}
    </button>
  )
}

/**
 * A secret in a read-only field: hidden until shown, with a copy button.
 * `onReveal` fetches it first when it is not at hand yet.
 */
export function SecretField({ value, onReveal, revealing = false, label = 'API key', id, hint }) {
  const [shown, setShown] = useState(false)
  const autoId = useId()
  const fieldId = id ?? autoId
  const reveal = async () => {
    if (!value && onReveal) await onReveal()
    setShown(true)
  }
  return (
    <div className="field">
      <label htmlFor={fieldId}>{label}</label>
      <div className="row">
        <input
          id={fieldId}
          type={shown && value ? 'text' : 'password'}
          className="mono grow"
          value={shown && value ? value : value ? '••••••••••••••••' : ''}
          placeholder={value ? undefined : 'Hidden'}
          readOnly
          onFocus={(e) => shown && e.target.select()}
        />
        {shown && value ? (
          <button type="button" className="btn btn-sm" onClick={() => setShown(false)}>
            Hide
          </button>
        ) : (
          <button type="button" className="btn btn-sm" onClick={reveal} disabled={revealing}>
            {revealing ? 'Loading…' : 'Show'}
          </button>
        )}
        <CopyButton value={shown ? value : null} />
      </div>
      {hint ? <span className="hint">{hint}</span> : null}
    </div>
  )
}

/**
 * A search box that searches on Enter or the button, never on an empty query.
 * Built as a form, so Enter works without a key handler.
 */
export function SearchBar({
  value,
  onChange,
  onSearch,
  placeholder,
  busy = false,
  label = 'Search',
  button = 'Search',
}) {
  return (
    <form
      className="row"
      role="search"
      onSubmit={(e) => {
        e.preventDefault()
        if (value.trim()) onSearch(value.trim())
      }}
    >
      <input
        type="search"
        className="grow"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={label}
      />
      <button type="submit" className="btn" disabled={busy || !value.trim()}>
        {busy ? 'Searching…' : button}
      </button>
    </form>
  )
}

/** A checkbox with its label and an optional hint underneath. */
export function CheckboxField({ label, hint, checked, onChange, disabled, id }) {
  const autoId = useId()
  const fieldId = id ?? autoId
  return (
    <div className="check">
      <input
        id={fieldId}
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        disabled={disabled}
      />
      <div className="stack-xs">
        <label htmlFor={fieldId}>{label}</label>
        {hint ? <span className="hint">{hint}</span> : null}
      </div>
    </div>
  )
}

/** A field's validation message, under the field. */
export function FieldError({ children }) {
  return children ? <span className="hint hint-error">{children}</span> : null
}
