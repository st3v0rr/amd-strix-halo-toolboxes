import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { checkMediaApiKey } from '../../../shared/media.js'
import { post, put } from '../api/client.js'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { FieldError, Section } from '../components/ui.jsx'
import { formatDate } from '../components/format.js'

/**
 * What only the Media API has on its detail page: its API key, and whether the
 * container still runs on the stored settings and key.
 *
 * The key is never shown — not here, not through the API. It can be replaced
 * by a fresh random one or by one of one's own, and only from a browser
 * session. The service reads it when it starts, hence the restart notice.
 *
 * @param {{name: string, status: object}} props status is GET /media
 */
export function MediaAccessCard({ name, status: s }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [custom, setCustom] = useState('')
  const [confirm, setConfirm] = useState(null)

  // Drift is about the container the stored settings describe; another Media
  // API container (an older name) has no settings of its own to drift from.
  const own = s.container?.name === name
  const refresh = () => {
    for (const key of [['media'], ['server', name], ['servers']]) {
      queryClient.invalidateQueries({ queryKey: key })
    }
  }

  const change = useMutation({
    mutationFn: ({ kind, value }) =>
      kind === 'custom' ? put('/media/secrets/api-key', { value }) : post('/media/secrets/api-key'),
    onSuccess: () => {
      // The service reads the key file when it starts.
      toast.success(
        s.container?.running
          ? `API key saved — Media API “${name}” uses it after the next restart.`
          : `API key saved — Media API “${name}” uses it from its next start.`,
      )
      setCustom('')
      setConfirm(null)
      refresh()
    },
    onError: (err) => toast.error(err),
  })

  const restart = useMutation({
    mutationFn: () => post(`/servers/${encodeURIComponent(name)}/restart`),
    onSuccess: () => {
      toast.success(`Media API “${name}” restarted.`)
      refresh()
    },
    onError: (err) => toast.error(err),
  })

  const key = s.secrets.apiKey
  const customProblem = custom ? checkMediaApiKey(custom) : null
  const busy = change.isPending || restart.isPending

  return (
    <Section className="span-all" title="Access">
      {own && s.drift.config ? (
        <div className="alert alert-info small">
          The container runs on older settings. Remove it on this page, then start the Media API again;
          replacing it while it runs is not offered, as that would not be safe.
        </div>
      ) : null}
      {own && s.drift.secrets ? (
        <div className="alert alert-warn small row-between wrap">
          <span>
            The API key was changed. The service reads it only on its next start — until then the old one
            applies.
          </span>
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => restart.mutate()}>
            {restart.isPending ? 'Restarting…' : 'Restart'}
          </button>
        </div>
      ) : null}
      {own
        ? s.warnings.map((w) => (
            <div
              key={w.text}
              className={`alert small ${w.level === 'danger' ? 'alert-danger' : 'alert-warn'}`}
            >
              {w.text}
            </div>
          ))
        : null}

      <dl className="kv">
        <dt>API key</dt>
        <dd>
          {key.configured ? (
            <>
              Fingerprint <code>{key.fingerprint}</code>
              <div className="small faint">Changed {formatDate(key.updatedAt)}</div>
            </>
          ) : (
            <span className="faint">Generated on the first start</span>
          )}
        </dd>
      </dl>
      <p className="small muted">
        The API key is never shown — neither here nor through the API. On the box,{' '}
        <code>cat {s.secrets.apiKeyFile}</code> reads it. It opens the playground through the playground’s own
        sign-in form; programs send it as <code>Authorization: Bearer …</code>.
      </p>

      <div className="row wrap">
        <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setConfirm('apiKey')}>
          Generate new API key
        </button>
        <form
          className="field grow"
          onSubmit={(e) => {
            e.preventDefault()
            if (custom && !customProblem) change.mutate({ kind: 'custom', value: custom })
          }}
        >
          <div className="row">
            <input
              aria-label="Own API key"
              className="grow"
              type="password"
              autoComplete="new-password"
              placeholder="Own API key: at least 16 characters, no spaces"
              value={custom}
              aria-invalid={Boolean(customProblem)}
              onChange={(e) => setCustom(e.target.value)}
            />
            <button type="submit" className="btn btn-sm" disabled={!custom || Boolean(customProblem) || busy}>
              {change.isPending && custom ? 'Saving…' : 'Set'}
            </button>
          </div>
          <FieldError>{customProblem}</FieldError>
        </form>
      </div>

      {confirm === 'apiKey' ? (
        <ConfirmDialog
          title="Generate new API key"
          danger
          confirmLabel="Generate"
          busyLabel="Generating…"
          busy={change.isPending}
          message="After the service’s next restart, every client with the old API key is refused, and all playground sessions end."
          onConfirm={() => change.mutate({ kind: 'apiKey' })}
          onClose={() => setConfirm(null)}
        />
      ) : null}
    </Section>
  )
}
