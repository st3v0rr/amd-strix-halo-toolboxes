import { createContext, useCallback, useContext, useMemo, useState } from 'react'

const ToastContext = createContext(null)

let nextId = 1

/**
 * Short messages in the corner.
 *
 * Wording: success names the thing and what happened — `Server “x” stopped.` —
 * a partial success is one `info` sentence, errors carry the server's message.
 * Errors are announced at once (role="alert"), everything else politely.
 */
export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])

  const dismiss = useCallback((id) => {
    setToasts((list) => list.filter((t) => t.id !== id))
  }, [])

  const push = useCallback(
    (message, kind = 'info', ttl = 6000) => {
      const id = nextId++
      setToasts((list) => [...list, { id, message, kind }])
      if (ttl) setTimeout(() => dismiss(id), ttl)
      return id
    },
    [dismiss],
  )

  const value = useMemo(
    () => ({
      push,
      dismiss,
      success: (msg) => push(msg, 'success'),
      error: (msg) => push(typeof msg === 'string' ? msg : msg?.message || 'Unknown error', 'error', 10000),
      info: (msg) => push(msg, 'info', 8000),
    }),
    [push, dismiss],
  )

  const item = (toast) => (
    <div key={toast.id} className={`toast toast-${toast.kind}`}>
      <span className="grow">{toast.message}</span>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => dismiss(toast.id)}
        aria-label="Dismiss"
      >
        ✕
      </button>
    </div>
  )

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-stack">
        <div role="alert" className="toast-group">
          {toasts.filter((t) => t.kind === 'error').map(item)}
        </div>
        <div role="status" aria-live="polite" className="toast-group">
          {toasts.filter((t) => t.kind !== 'error').map(item)}
        </div>
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast must be used inside ToastProvider')
  return ctx
}
