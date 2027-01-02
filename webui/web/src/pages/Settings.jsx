import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { MIN_PASSWORD_LENGTH, PORT_MAX, PORT_MIN, USERNAME_RE } from '../../../shared/constants.js'
import { del, get, post, put } from '../api/client.js'
import { useAuth } from '../auth/AuthContext.jsx'
import { ImageSelect } from '../components/ImageSelect.jsx'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatDate } from '../components/format.js'
import { CheckboxField, CopyButton, FieldError, QueryState, Section } from '../components/ui.jsx'
import { useReloadAfterRestart } from './system/useReloadAfterRestart.js'

const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max

/**
 * One page, two kinds of card: "General settings" is one form saved with its
 * own "Save" button; MCP access, Service and Account below each act at once.
 * The general card holds all saved-together fields, so the boundary of that
 * "Save" is the card's border.
 */
export function Settings() {
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => get('/settings'),
  })

  return (
    <>
      <PageHead
        title="Settings"
        description="Model directories, defaults for new servers, credentials and the service itself."
      />
      <QueryState query={settings}>
        {(data) => (
          <>
            <GeneralCard data={data} />
            <McpCard apiToken={data.apiToken} />
            <ServiceCard />
            <AccountCard username={data.username} />
          </>
        )}
      </QueryState>
    </>
  )
}

function GeneralCard({ data }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [form, setForm] = useState(data.settings)
  const [hfToken, setHfToken] = useState('')
  const [confirmClear, setConfirmClear] = useState(false)

  // Adopt fresh settings after a save or a refetch.
  useEffect(() => {
    if (data?.settings) setForm(data.settings)
  }, [data])

  const clearToken = useMutation({
    mutationFn: () => del('/settings/hf-token'),
    onSuccess: (result) => {
      if (result.wasSet) toast.success('Hugging Face token removed.')
      else toast.info('No Hugging Face token was set.')
      setHfToken('')
      setConfirmClear(false)
      queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
    onError: (err) => toast.error(err),
  })

  const save = useMutation({
    mutationFn: (patch) => put('/settings', patch),
    onSuccess: () => {
      toast.success('Settings saved.')
      setHfToken('')
      queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
    onError: (err) => toast.error(err),
  })

  const field = (key, value) => setForm((f) => ({ ...f, [key]: value }))
  const num = (key) => (e) => field(key, Number(e.target.value))

  const portInvalid = !inRange(form.port, PORT_MIN, PORT_MAX)
  const downloadsInvalid = !inRange(form.maxConcurrentDownloads, 1, 3)
  const intervalInvalid = !inRange(form.imageCheckIntervalHours, 1, 168)
  const invalid = portInvalid || downloadsInvalid || intervalInvalid

  function onSubmit(event) {
    event.preventDefault()
    if (invalid) return
    const patch = { ...form }
    if (hfToken.trim()) patch.hfToken = hfToken.trim()
    save.mutate(patch)
  }

  return (
    <Section
      title="General settings"
      description="Everything in this card is saved together with “Save” at its end. The cards below act immediately."
    >
      <form className="stack" onSubmit={onSubmit}>
        <h3>Paths and network</h3>
        <div className="form-grid">
          <div className="field span-all">
            <label htmlFor="modelsDir">Model directory</label>
            <input
              id="modelsDir"
              type="text"
              value={form.modelsDir}
              onChange={(e) => field('modelsDir', e.target.value)}
            />
            <span className="hint">
              Absolute path on the host. Mounted at /workspace/models in the containers.
            </span>
          </div>
          <div className="field span-all">
            <label htmlFor="mediaModelsDir">Media API model directory</label>
            <input
              id="mediaModelsDir"
              type="text"
              value={form.mediaModelsDir ?? ''}
              onChange={(e) => field('mediaModelsDir', e.target.value)}
            />
            <span className="hint">
              The Media API&apos;s own tree with diffusion_models, text_encoders, loras and so on — separate
              from the GGUFs. Mounted at /models unless the Media API has a directory of its own configured.
            </span>
          </div>
          <div className="field">
            <label htmlFor="bindAddress">Bind address</label>
            <input
              id="bindAddress"
              type="text"
              value={form.bindAddress}
              onChange={(e) => field('bindAddress', e.target.value)}
            />
            <span className="hint">Takes effect after a service restart.</span>
          </div>
          <div className="field">
            <label htmlFor="port">Port</label>
            <input
              id="port"
              type="number"
              min={PORT_MIN}
              max={PORT_MAX}
              value={form.port}
              onChange={num('port')}
            />
            <span className="hint">Takes effect after a service restart.</span>
            <FieldError>{portInvalid ? `Choose a port from ${PORT_MIN} to ${PORT_MAX}.` : null}</FieldError>
          </div>
        </div>

        <h3>Defaults for new servers</h3>
        <div className="form-grid">
          <div className="field span-all">
            <label htmlFor="defaultImage">Image</label>
            <ImageSelect
              id="defaultImage"
              value={form.defaultImage}
              onChange={(e) => field('defaultImage', e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="defaultCtxSize">Context size (tokens)</label>
            <input
              id="defaultCtxSize"
              type="number"
              min="1"
              value={form.defaultCtxSize}
              onChange={num('defaultCtxSize')}
            />
          </div>
          <div className="field">
            <label htmlFor="defaultGpuLayers">GPU layers</label>
            <input
              id="defaultGpuLayers"
              type="number"
              min="0"
              value={form.defaultGpuLayers}
              onChange={num('defaultGpuLayers')}
            />
          </div>
          <div className="field">
            <label htmlFor="defaultThreads">Threads</label>
            <input
              id="defaultThreads"
              type="number"
              min="1"
              value={form.defaultThreads}
              onChange={num('defaultThreads')}
            />
          </div>
        </div>

        <h3>Downloads and images</h3>
        <div className="form-grid">
          <div className="field">
            <label htmlFor="maxConcurrentDownloads">Parallel downloads</label>
            <input
              id="maxConcurrentDownloads"
              type="number"
              min="1"
              max="3"
              value={form.maxConcurrentDownloads}
              onChange={num('maxConcurrentDownloads')}
            />
            <span className="hint">Network and disk are the bottleneck — more than one rarely helps.</span>
            <FieldError>{downloadsInvalid ? 'Choose 1 to 3.' : null}</FieldError>
          </div>
          <div className="field">
            <label htmlFor="imageCheckIntervalHours">Image check interval (hours)</label>
            <input
              id="imageCheckIntervalHours"
              type="number"
              min="1"
              max="168"
              value={form.imageCheckIntervalHours}
              onChange={num('imageCheckIntervalHours')}
            />
            <FieldError>{intervalInvalid ? 'Choose 1 to 168 hours.' : null}</FieldError>
          </div>
        </div>

        <CheckboxField
          label="Use hf_transfer"
          hint="Faster, but progress is reported in coarser steps."
          checked={form.useHfTransfer}
          onChange={(value) => field('useHfTransfer', value)}
        />
        <CheckboxField
          label="Allow any image reference"
          checked={form.allowCustomImages}
          onChange={(value) => field('allowCustomImages', value)}
        />
        {form.allowCustomImages ? (
          <div className="alert alert-warn small">
            Containers get <code>/dev/kfd</code> and <code>seccomp=unconfined</code>. A custom Media API image
            is also trusted completely with its registry profiles: model checks and downloads run that
            image&apos;s code and download sources. Use this only for trusted images.
          </div>
        ) : null}

        <h3>Hugging Face</h3>
        <div className="field">
          <label htmlFor="hfToken">
            {data.hfToken.configured ? 'New Hugging Face token' : 'Hugging Face token'}
          </label>
          <input
            id="hfToken"
            type="password"
            autoComplete="off"
            placeholder={data.hfToken.configured ? 'Enter a new token to replace the stored one' : 'Not set'}
            value={hfToken}
            onChange={(e) => setHfToken(e.target.value)}
          />
          <span className="hint">Needed for gated repositories only. Stored, but never shown again.</span>
        </div>
        {data.hfToken.configured ? (
          <div className="row wrap">
            <span className="small">
              Stored token <code>{data.hfToken.hint}</code>.
            </span>
            <button
              type="button"
              className="btn btn-sm btn-danger"
              disabled={clearToken.isPending}
              onClick={() => setConfirmClear(true)}
            >
              Remove token
            </button>
            <span className="small faint">Takes effect at once, without “Save”.</span>
          </div>
        ) : null}

        <CheckboxField
          label="Turn off Xet transfers (force plain HTTPS)"
          hint="With a token set, downloads go through Xet. If a download stays at 0 %, this option usually fixes it — the token still works for gated repositories."
          checked={form.disableXet}
          onChange={(value) => field('disableXet', value)}
        />

        <div className="row">
          <button className="btn btn-primary" type="submit" disabled={save.isPending || invalid}>
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
          {invalid ? <span className="small faint">Fix the marked fields first.</span> : null}
        </div>
      </form>

      {confirmClear ? (
        <ConfirmDialog
          title="Remove token"
          danger
          confirmLabel="Remove"
          busyLabel="Removing…"
          busy={clearToken.isPending}
          message="Remove the stored Hugging Face token? Downloads from gated repositories fail until a new one is saved."
          onConfirm={() => clearToken.mutate()}
          onClose={() => setConfirmClear(false)}
        />
      ) : null}
    </Section>
  )
}

/**
 * Username and password in one form: both are proven by the same current
 * password, so splitting them would mean typing it twice to change both.
 */
function AccountCard({ username }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const { refresh } = useAuth()

  const [name, setName] = useState(username ?? '')
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [repeat, setRepeat] = useState('')

  // Adopt the stored name once it arrives, without discarding an edit.
  const [touched, setTouched] = useState(false)
  useEffect(() => {
    if (!touched && username) setName(username)
  }, [username, touched])

  const nameChanged = name.trim() !== '' && name.trim() !== username
  const passwordChanged = next.length > 0
  const mismatch = passwordChanged && repeat !== next
  const tooShort = passwordChanged && next.length < MIN_PASSWORD_LENGTH
  const nameInvalid = nameChanged && !USERNAME_RE.test(name.trim())

  const canSubmit =
    current.length > 0 && (nameChanged || passwordChanged) && !mismatch && !tooShort && !nameInvalid

  const save = useMutation({
    mutationFn: ({ changeName, changePassword }) => {
      const body = { currentPassword: current }
      if (changeName) body.username = name.trim()
      if (changePassword) body.newPassword = next
      return post('/auth/account', body)
    },
    onSuccess: async (_result, { changeName, changePassword }) => {
      toast.success(
        changeName && changePassword
          ? 'Username and password changed.'
          : changeName
            ? 'Username changed.'
            : 'Password changed.',
      )
      setCurrent('')
      setNext('')
      setRepeat('')
      setTouched(false)
      queryClient.invalidateQueries({ queryKey: ['settings'] })
      await refresh()
    },
    onError: (err) => toast.error(err),
  })

  return (
    <Section
      title="Account"
      description="Change username and password. Other signed-in sessions are signed out."
    >
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault()
          if (canSubmit)
            save.mutate({
              changeName: nameChanged,
              changePassword: passwordChanged,
            })
        }}
      >
        <div className="field">
          <label htmlFor="acc-name">Username</label>
          <input
            id="acc-name"
            type="text"
            autoComplete="username"
            value={name}
            onChange={(e) => {
              setTouched(true)
              setName(e.target.value)
            }}
          />
          <FieldError>
            {nameInvalid ? 'Letters, digits and . _ - @ + only (up to 64 characters, no spaces).' : null}
          </FieldError>
        </div>

        <div className="form-grid">
          <div className="field">
            <label htmlFor="acc-next">New password</label>
            <input
              id="acc-next"
              type="password"
              autoComplete="new-password"
              placeholder="Leave empty to keep it"
              value={next}
              onChange={(e) => setNext(e.target.value)}
            />
            <FieldError>{tooShort ? `At least ${MIN_PASSWORD_LENGTH} characters.` : null}</FieldError>
          </div>

          <div className="field">
            <label htmlFor="acc-repeat">Repeat new password</label>
            <input
              id="acc-repeat"
              type="password"
              autoComplete="new-password"
              disabled={!passwordChanged}
              value={repeat}
              onChange={(e) => setRepeat(e.target.value)}
            />
            <FieldError>{mismatch ? 'The passwords do not match.' : null}</FieldError>
          </div>
        </div>

        <div className="field">
          <label htmlFor="acc-current">Current password</label>
          <input
            id="acc-current"
            type="password"
            autoComplete="current-password"
            required
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
          <span className="hint">Required to confirm any change.</span>
        </div>

        <div className="row">
          <button className="btn btn-primary" type="submit" disabled={!canSubmit || save.isPending}>
            {save.isPending ? 'Saving…' : 'Change account'}
          </button>
          {!nameChanged && !passwordChanged ? <span className="small faint">Nothing changed.</span> : null}
        </div>
      </form>

      <p className="small faint">
        Locked out? On the box, <code>webui/scripts/shx-passwd --generate</code> sets a new password and{' '}
        <code>--username &lt;name&gt;</code> the username.
      </p>
    </Section>
  )
}

/**
 * The token that lets Claude Desktop, Hermes Agent or any other MCP client run
 * the box. Shown once, right after it is issued — the server keeps only a
 * hash, so the snippets below can carry the real token only in that moment.
 */
function McpCard({ apiToken }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [fresh, setFresh] = useState(null)
  const [client, setClient] = useState('claude-desktop')
  const [confirmRevoke, setConfirmRevoke] = useState(false)

  const issue = useMutation({
    mutationFn: () => post('/settings/api-token'),
    onSuccess: (result) => {
      setFresh(result.token)
      toast.success(
        result.replaced ? 'New MCP token generated. The old one no longer works.' : 'MCP token generated.',
      )
      queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
    onError: (err) => toast.error(err),
  })

  const revoke = useMutation({
    mutationFn: () => del('/settings/api-token'),
    onSuccess: () => {
      setFresh(null)
      setConfirmRevoke(false)
      toast.success('MCP token revoked.')
      queryClient.invalidateQueries({ queryKey: ['settings'] })
    },
    onError: (err) => toast.error(err),
  })

  const url = `${window.location.origin}/mcp`
  const token = fresh ?? '<MCP token>'
  const snippet = MCP_CLIENTS[client].snippet(url, token)

  return (
    <Section
      title="MCP access"
      description={
        <>
          At <code>{url}</code> this box speaks the Model Context Protocol. An agent such as Claude Desktop or
          Hermes Agent can then do everything this interface can: start and stop servers, download and delete
          models, change the firewall and settings. Only the username, the password and this token itself are
          out of its reach.
        </>
      }
    >
      <div className="row wrap">
        {apiToken?.configured ? (
          <span className="small">
            Token <code>{apiToken.hint}</code>, generated {formatDate(apiToken.createdAt)}.
          </span>
        ) : (
          <span className="small faint">No token — the MCP endpoint refuses every request.</span>
        )}
      </div>

      <div className="row wrap">
        <button
          type="button"
          className="btn btn-primary"
          disabled={issue.isPending || revoke.isPending}
          onClick={() => issue.mutate()}
        >
          {issue.isPending ? 'Generating…' : apiToken?.configured ? 'Generate new token' : 'Generate token'}
        </button>
        {apiToken?.configured ? (
          <button
            type="button"
            className="btn btn-danger"
            disabled={revoke.isPending || issue.isPending}
            onClick={() => setConfirmRevoke(true)}
          >
            {revoke.isPending ? 'Revoking…' : 'Revoke token'}
          </button>
        ) : null}
        {apiToken?.configured && !fresh ? (
          <span className="small faint">A new token replaces the old one at once.</span>
        ) : null}
      </div>

      {fresh ? (
        <div className="field">
          <label htmlFor="mcp-token">MCP token</label>
          <div className="row">
            <input
              id="mcp-token"
              className="grow mono"
              type="text"
              readOnly
              value={fresh}
              onFocus={(e) => e.target.select()}
            />
            <CopyButton value={fresh} />
          </div>
          <span className="hint text-warn">
            Shown once — copy it now. Whoever holds it controls the box; treat it like a password.
          </span>
        </div>
      ) : null}

      <div className="stack-sm">
        <div className="row wrap" role="group" aria-label="MCP client">
          {Object.entries(MCP_CLIENTS).map(([key, entry]) => (
            <button
              key={key}
              type="button"
              aria-pressed={client === key}
              className={`btn btn-sm${client === key ? ' btn-primary' : ''}`}
              onClick={() => setClient(key)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <span className="hint">{MCP_CLIENTS[client].where}</span>
        <pre className="snippet">{snippet}</pre>
        <div className="row">
          <CopyButton value={snippet} />
          {!fresh ? (
            <span className="small faint">
              Replace the placeholder — or generate a new token, which then appears here already.
            </span>
          ) : null}
        </div>
      </div>

      {confirmRevoke ? (
        <ConfirmDialog
          title="Revoke token"
          danger
          confirmLabel="Revoke"
          busyLabel="Revoking…"
          busy={revoke.isPending}
          message="Revoke the MCP token? Every MCP client using it loses access at once."
          onConfirm={() => revoke.mutate()}
          onClose={() => setConfirmRevoke(false)}
        />
      ) : null}
    </Section>
  )
}

const MCP_CLIENTS = {
  'claude-desktop': {
    label: 'Claude Desktop',
    where:
      'In claude_desktop_config.json (Settings → Developer → Edit config), then restart Claude Desktop. Needs Node.js on that computer; mcp-remote translates between Claude Desktop and this endpoint.',
    snippet: (url, token) =>
      JSON.stringify(
        {
          mcpServers: {
            'strix-halo': {
              command: 'npx',
              args: ['-y', 'mcp-remote', url, '--allow-http', '--header', 'Authorization:${SHX_AUTH}'],
              env: { SHX_AUTH: `Bearer ${token}` },
            },
          },
        },
        null,
        2,
      ),
  },
  hermes: {
    label: 'Hermes Agent',
    where: 'In ~/.hermes/config.yaml, then restart Hermes.',
    snippet: (url, token) =>
      `mcp_servers:\n  strix-halo:\n    url: "${url}"\n    headers:\n      Authorization: "Bearer ${token}"\n`,
  },
  'claude-code': {
    label: 'Claude Code',
    where: 'Run in a terminal.',
    snippet: (url, token) =>
      `claude mcp add --transport http strix-halo ${url} \\\n  --header "Authorization: Bearer ${token}"`,
  },
}

/** Restart the service from the browser — the counterpart to systemctl restart. */
function ServiceCard() {
  const toast = useToast()
  const [confirming, setConfirming] = useState(false)
  const [restarting, setRestarting] = useState(false)

  const { timedOut } = useReloadAfterRestart(
    async () => {
      await get('/health')
      return true
    },
    { active: restarting, intervalMs: 1000, timeoutMs: 120_000 },
  )

  const restart = useMutation({
    mutationFn: () => post('/system/restart'),
    onSuccess: (result) => {
      setConfirming(false)
      setRestarting(true)
      toast.info(
        result.interruptedJobs?.length
          ? `Service restarting. Interrupted: ${result.interruptedJobs.join(', ')}.`
          : 'Service restarting — the page reloads once it is back.',
      )
    },
    onError: (err) => toast.error(err),
  })

  return (
    <Section
      title="Service"
      description="Restarts the app. Running servers are not affected — a running download is interrupted and can be resumed afterwards."
    >
      <div className="row">
        <button
          type="button"
          className="btn btn-danger"
          disabled={restart.isPending || restarting}
          onClick={() => setConfirming(true)}
        >
          {restarting ? 'Restarting…' : 'Restart service'}
        </button>
        {restarting && !timedOut ? (
          <span className="small faint">The page reloads once the service answers again.</span>
        ) : null}
      </div>
      {timedOut ? (
        <div className="alert alert-warn small">
          The service has not answered for two minutes. Check it on the box with{' '}
          <code>systemctl --user status</code>, then reload the page.
        </div>
      ) : null}

      {confirming ? (
        <ConfirmDialog
          title="Restart service"
          danger
          confirmLabel="Restart"
          busyLabel="Restarting…"
          busy={restart.isPending}
          message="Restart the service? Running downloads and other jobs are interrupted; downloads can be resumed afterwards."
          onConfirm={() => restart.mutate()}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </Section>
  )
}
