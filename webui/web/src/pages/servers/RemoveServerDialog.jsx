import { ConfirmDialog } from '../../components/Modal.jsx'

/** The question before a server is removed, the same from the list and its page. */
export function RemoveServerDialog({ name, busy, onConfirm, onClose }) {
  return (
    <ConfirmDialog
      title="Remove server"
      danger
      confirmLabel="Remove"
      busyLabel="Removing…"
      busy={busy}
      message={<p>Server “{name}” is stopped and its container removed. The model files stay on disk.</p>}
      onConfirm={onConfirm}
      onClose={onClose}
    />
  )
}
