import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { MEDIA_PORT } from '../../../shared/constants.js'
import { get } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { StartNotice, useStartNotice } from '../components/StartNotice.jsx'
import { CheckboxField, FieldError, QueryState } from '../components/ui.jsx'
import { mediaStartBody, mediaStartErrors, mediaStartForm } from './mediaStart.js'
import { inputValue, useStartServer } from './servers/useStartServer.js'

/**
 * Start the Media API.
 *
 * Deliberately small: a name, a port, whether the port is reachable from the
 * network and, optionally, an API key of one's own. Left empty, the stored key
 * stays (or one is generated on the first start); it can also be changed later
 * on the detail page, like autostart. Image, directories, limits and the
 * service's switches keep their stored settings, whose defaults fit this box;
 * the models are downloaded under "Media API models".
 *
 * Like every server here it then lives in the server list: start, stop, logs,
 * removal and its API key are on its detail page.
 */
export function StartMediaApiDialog({ onClose }) {
  const status = useQuery({
    queryKey: ['media'],
    queryFn: () => get('/media'),
  })

  // The stored settings until the first edit; after that the form as edited,
  // which a later refetch must not undo.
  const [edited, setEdited] = useState(null)
  const { start, conflictName, clearConflict } = useStartServer({
    kind: 'media',
    onClose,
    invalidate: [['media'], ['media-models']],
  })

  const s = status.data
  const form = edited ?? (s ? mediaStartForm(s.config) : null)
  const errors = form ? mediaStartErrors(form) : {}
  const invalid = Object.keys(errors).length > 0
  const imageMissing = Boolean(s && !s.image.installed)
  // One service per box: its container existing is the usual case, so say so
  // before the start is refused rather than after.
  const existing = conflictName ?? s?.container?.name ?? null
  const notice = useStartNotice({
    role: 'media',
    port: form?.port,
    name: form?.name,
  })

  const update = (key, value) => {
    setEdited({ ...form, [key]: value })
    clearConflict()
  }
  // The port stays text here: mediaStart.js reads and checks it as typed.
  const set = (key) => (e) => update(key, e.target.type === 'number' ? e.target.value : inputValue(e))

  function submit(event) {
    event.preventDefault()
    if (!form || invalid || imageMissing) return
    start.mutate(mediaStartBody(form, s.config))
  }

  return (
    <Modal
      title="Start Media API"
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={start.isPending}>
            Cancel
          </button>
          <button
            type="submit"
            form="start-media-form"
            className="btn btn-primary"
            disabled={
              start.isPending ||
              !form ||
              invalid ||
              imageMissing ||
              Boolean(existing) ||
              Boolean(notice.portTakenBy)
            }
          >
            {start.isPending ? 'Starting…' : 'Start'}
          </button>
        </>
      }
    >
      <QueryState query={status}>
        {() => (
          <form id="start-media-form" className="stack" onSubmit={submit}>
            <StartNotice notice={notice} port={form.port} conflictName={existing} onClose={onClose} />

            {imageMissing ? (
              <div className="alert alert-warn small">
                The image <code>{s.image.ref}</code> is not available locally.{' '}
                <Link to="/images" onClick={onClose}>
                  Pull it under Images
                </Link>{' '}
                to start the Media API.
              </div>
            ) : null}

            <div className="form-grid">
              <div className="field">
                <label htmlFor="m-name">Name</label>
                <input
                  id="m-name"
                  type="text"
                  required
                  value={form.name}
                  aria-invalid={Boolean(errors.name)}
                  onChange={set('name')}
                />
                <FieldError>{errors.name}</FieldError>
              </div>
              <div className="field">
                <label htmlFor="m-port">Host port</label>
                <input
                  id="m-port"
                  type="number"
                  required
                  value={form.port}
                  aria-invalid={Boolean(errors.port)}
                  onChange={set('port')}
                />
                {errors.port ? (
                  <FieldError>{errors.port}</FieldError>
                ) : (
                  <span className="hint">Always {MEDIA_PORT} inside the container.</span>
                )}
              </div>
            </div>

            <CheckboxField
              label="Reachable from the network"
              hint={
                form.exposed
                  ? 'On: listens on every interface of the box.'
                  : 'Off: only reachable on this box (127.0.0.1).'
              }
              checked={form.exposed}
              onChange={(exposed) => update('exposed', exposed)}
            />

            <div className="field">
              <label htmlFor="m-api-key">API key (optional)</label>
              <input
                id="m-api-key"
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                placeholder={s.secrets.apiKey.configured ? 'Keep the stored key' : 'Generate a random key'}
                value={form.apiKey}
                aria-invalid={Boolean(errors.apiKey)}
                onChange={set('apiKey')}
              />
              {errors.apiKey ? (
                <FieldError>{errors.apiKey}</FieldError>
              ) : (
                <span className="hint">
                  {form.apiKey
                    ? 'Stored only if the start succeeds — otherwise the previous key stays.'
                    : s.secrets.apiKey.configured
                      ? 'Empty: the stored key stays unchanged.'
                      : 'Empty: a random key is generated on the first start.'}{' '}
                  It can be changed later on the detail page, as can autostart.
                </span>
              )}
            </div>

            <div className="alert alert-info small stack-xs">
              <div>
                Models: <code>{s.effective.modelsDir}</code>
                {s.config.modelsReadOnly ? ' (read-only)' : ''}
              </div>
              <div>
                Data: <code>{s.effective.dataDir}</code>
              </div>
              <div className="faint mt-1">
                Models are downloaded under{' '}
                <Link to="/media-models" onClick={onClose}>
                  “Media API models”
                </Link>
                ; the service sees new files without a restart.
              </div>
            </div>
          </form>
        )}
      </QueryState>
    </Modal>
  )
}
