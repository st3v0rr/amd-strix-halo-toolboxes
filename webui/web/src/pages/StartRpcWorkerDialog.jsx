import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { NAME_RE, PORT_MAX, PORT_MIN, RPC_PORT, SERVER_DEFAULTS } from '../../../shared/constants.js'
import { get } from '../api/client.js'
import { ImageSelect } from '../components/ImageSelect.jsx'
import { Modal } from '../components/Modal.jsx'
import { StartNotice, useStartNotice } from '../components/StartNotice.jsx'
import { FieldError } from '../components/ui.jsx'
import { inputValue, useStartServer } from './servers/useStartServer.js'

/**
 * Start a ggml-rpc-server that lends this machine's GPU to a llama-server
 * running on another box.
 *
 * Deliberately much smaller than StartServerDialog: a worker has no model, no
 * context size and no API key. Everything it needs is an image and a port.
 */
export function StartRpcWorkerDialog({ onClose }) {
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => get('/settings'),
  })

  const [form, setForm] = useState({
    name: 'rpc-worker',
    image: SERVER_DEFAULTS.image,
    port: RPC_PORT,
  })
  const { start, conflictName, clearConflict, replace, setReplace } = useStartServer({ kind: 'rpc', onClose })

  useEffect(() => {
    const s = settings.data?.settings
    if (!s) return
    setForm((f) => ({ ...f, image: s.defaultImage }))
  }, [settings.data])

  const set = (key) => (e) => {
    const value = inputValue(e)
    setForm((f) => ({ ...f, [key]: value }))
    clearConflict()
  }

  const errors = {}
  if (!NAME_RE.test(form.name))
    errors.name = 'Up to 63 letters, digits, dots, underscores and hyphens, starting with a letter or digit.'
  if (!Number.isInteger(form.port) || form.port < PORT_MIN || form.port > PORT_MAX)
    errors.port = `Between ${PORT_MIN} and ${PORT_MAX}.`
  const invalid = Object.keys(errors).length > 0

  const allowCustom = settings.data?.settings?.allowCustomImages
  const notice = useStartNotice({
    role: 'rpc',
    port: form.port,
    name: form.name,
  })

  function submit(event) {
    event.preventDefault()
    if (invalid || notice.portTakenBy) return
    start.mutate({ ...form, role: 'rpc', replace })
  }

  return (
    <Modal
      title="Start RPC worker"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={start.isPending}>
            Cancel
          </button>
          <button
            type="submit"
            form="start-rpc-form"
            className="btn btn-primary"
            disabled={start.isPending || invalid || Boolean(notice.portTakenBy)}
          >
            {start.isPending ? 'Starting…' : 'Start'}
          </button>
        </>
      }
    >
      <form id="start-rpc-form" className="stack" onSubmit={submit}>
        <p className="small faint">
          The worker lends this machine’s GPU to a llama-server on another machine. No model is needed here —
          the weights arrive over the network.
        </p>

        <StartNotice
          notice={notice}
          port={form.port}
          conflictName={conflictName}
          replace={replace}
          onReplace={setReplace}
          onClose={onClose}
        />

        <div className="form-grid">
          <div className="field">
            <label htmlFor="rpc-name">Name</label>
            <input
              id="rpc-name"
              type="text"
              required
              value={form.name}
              aria-invalid={Boolean(errors.name)}
              onChange={set('name')}
            />
            <FieldError>{errors.name}</FieldError>
          </div>
          <div className="field">
            <label htmlFor="rpc-port">Host port</label>
            <input
              id="rpc-port"
              type="number"
              required
              value={form.port}
              aria-invalid={Boolean(errors.port)}
              onChange={set('port')}
            />
            {errors.port ? (
              <FieldError>{errors.port}</FieldError>
            ) : (
              <span className="hint">Always {RPC_PORT} inside the container.</span>
            )}
          </div>
        </div>

        <div className="field">
          <label htmlFor="rpc-image">Image</label>
          {allowCustom ? (
            <input id="rpc-image" type="text" value={form.image} onChange={set('image')} />
          ) : (
            <ImageSelect id="rpc-image" value={form.image} onChange={set('image')} />
          )}
          <span className="hint">
            Must be the same build on every node of the cluster — the RPC protocol is not compatible between
            llama.cpp versions.
          </span>
        </div>
      </form>
    </Modal>
  )
}
