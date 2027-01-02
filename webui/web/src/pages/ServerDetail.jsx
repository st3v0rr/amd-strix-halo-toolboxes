import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useNavigate, useParams } from 'react-router-dom'

import { mediaPlaygroundLink } from '../../../shared/media.js'
import { del, get, post, put } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { LogView } from '../components/LogView.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { containerState } from '../components/status.js'
import { CheckboxField, SecretField, Section, StateBadge } from '../components/ui.jsx'
import { formatBytes, formatDate, formatNumber, plural } from '../components/format.js'
import { MediaAccessCard } from './MediaAccessCard.jsx'
import { ProfileDialog } from './ProfileDialog.jsx'
import { RemoveServerDialog } from './servers/RemoveServerDialog.jsx'
import { containerPortOf, endpointLabel, hostPortLabel, reachState, roleLabel } from './servers/endpoint.js'

const VERB_DONE = { start: 'started', stop: 'stopped', restart: 'restarted' }

export function ServerDetail() {
  const { name } = useParams()
  const toast = useToast()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const key = ['server', name]
  const server = useQuery({
    queryKey: key,
    queryFn: () => get(`/servers/${encodeURIComponent(name)}`),
    refetchInterval: 5000,
  })

  const isRpc = server.data?.server?.role === 'rpc'
  const isMedia = server.data?.server?.role === 'media'
  const isLoom = server.data?.server?.engine === 'loom'

  // A Loom server's API key is a file of its own, in neither its command nor
  // its environment; shown only when asked for, from the same draft "Save as
  // profile" reads.
  const [loomKey, setLoomKey] = useState(null)
  const revealKey = useMutation({
    mutationFn: () => get(`/servers/${encodeURIComponent(name)}/profile-draft`),
    onSuccess: (data) => setLoomKey(data.profile.apiKey || ''),
    onError: (err) => toast.error(err),
  })

  // The Media API's key, drift and service view; fingerprints only, never values.
  const media = useQuery({
    queryKey: ['media'],
    queryFn: () => get('/media'),
    enabled: isMedia,
    refetchInterval: isMedia ? 10000 : false,
  })

  const mediaAutostart = useMutation({
    mutationFn: (autostart) => put('/media/config', { autostart }),
    onSuccess: (result) => {
      toast.success(
        result.config.autostart
          ? `Media API “${name}” now starts automatically when the box boots.`
          : `Media API “${name}” no longer starts automatically.`,
      )
      queryClient.invalidateQueries({ queryKey: ['media'] })
    },
    onError: (err) => toast.error(err),
  })

  // Filled from the container, then handed to the normal profile dialog — so
  // it is still named and autostart decided before anything is written.
  const [profileDraft, setProfileDraft] = useState(null)
  const draft = useMutation({
    mutationFn: () => get(`/servers/${encodeURIComponent(name)}/profile-draft`),
    onSuccess: (data) => setProfileDraft(data.profile),
    onError: (err) => toast.error(err),
  })

  const health = useQuery({
    queryKey: ['server-health', name],
    queryFn: () => get(`/servers/${encodeURIComponent(name)}/health`),
    // An RPC worker has no /health — the probe is a bare TCP connect, and
    // ggml-rpc-server logs every one of them as an accepted-then-closed
    // connection. On a timer that buries the messages the log was opened
    // for, so a worker is probed once and then only on demand.
    refetchInterval: isRpc ? false : 10000,
    enabled: Boolean(server.data?.server?.running),
  })

  const action = useMutation({
    mutationFn: (verb) => post(`/servers/${encodeURIComponent(name)}/${verb}`),
    onSuccess: (_data, verb) => {
      toast.success(`Server “${name}” ${VERB_DONE[verb]}.`)
      queryClient.invalidateQueries({ queryKey: key })
      queryClient.invalidateQueries({ queryKey: ['servers'] })
    },
    onError: (err) => toast.error(err),
  })

  // Walking the volume costs a directory tree, so it is fetched once per visit
  // and only for a worker — a llama-server has no such cache.
  const cache = useQuery({
    queryKey: ['server-cache', name],
    queryFn: () => get(`/servers/${encodeURIComponent(name)}/cache`),
    enabled: isRpc,
    retry: false,
  })

  const [confirmClear, setConfirmClear] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)

  const clearCache = useMutation({
    mutationFn: () => del(`/servers/${encodeURIComponent(name)}/cache`),
    onSuccess: (result) => {
      if (result.cleared) toast.success(`Tensor cache cleared — ${formatBytes(result.freedBytes)} freed.`)
      else toast.info('There was no tensor cache yet.')
      setConfirmClear(false)
      queryClient.invalidateQueries({ queryKey: ['server-cache', name] })
    },
    onError: (err) => toast.error(err),
  })

  const remove = useMutation({
    mutationFn: () => del(`/servers/${encodeURIComponent(name)}`),
    onSuccess: () => {
      toast.success(`Server “${name}” removed.`)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
      navigate('/servers')
    },
    onError: (err) => toast.error(err),
  })

  if (server.isError && !server.data) {
    return (
      <>
        <PageHead title={name} />
        <div className="alert alert-danger">{server.error.message}</div>
        <Link to="/servers">Back to servers</Link>
      </>
    )
  }

  const s = server.data?.server
  // From the container's own labels; a reverse proxy only counts for the
  // container the stored settings describe.
  const playground =
    isMedia && s?.running
      ? mediaPlaygroundLink(
          {
            publicUrl: media.data?.config?.name === name ? media.data.config.publicUrl : '',
            bindAddress: s.bindAddress,
            port: s.hostPort,
          },
          window.location.hostname,
        )
      : null

  return (
    <>
      <PageHead title={name} description={s ? roleLabel(s) : undefined}>
        {s ? (
          <>
            <button
              className="btn"
              type="button"
              onClick={() => action.mutate(s.running ? 'stop' : 'start')}
              disabled={action.isPending}
            >
              {s.running ? 'Stop' : 'Start'}
            </button>
            <button
              className="btn"
              type="button"
              onClick={() => action.mutate('restart')}
              disabled={action.isPending}
            >
              Restart
            </button>
            {isRpc || isMedia ? null : (
              <button className="btn" type="button" onClick={() => draft.mutate()} disabled={draft.isPending}>
                {draft.isPending ? 'Reading…' : 'Save as profile'}
              </button>
            )}
            {isMedia ? (
              <Link className="btn" to="/media-models">
                Media API models
              </Link>
            ) : null}
            <button
              className="btn btn-danger"
              type="button"
              onClick={() => setConfirmRemove(true)}
              disabled={remove.isPending}
            >
              Remove
            </button>
            {playground?.url ? (
              <a className="btn btn-primary" href={playground.url} target="_blank" rel="noopener noreferrer">
                Open playground
              </a>
            ) : null}
          </>
        ) : null}
      </PageHead>

      {s ? (
        <div className="detail-grid">
          <Section title="Configuration" actions={<StateBadge state={containerState(s.state)} />}>
            <dl className="kv">
              <dt>Role</dt>
              <dd>{roleLabel(s)}</dd>
              {isRpc || isMedia ? null : (
                <>
                  <dt>{isLoom ? 'Loom package' : 'Model'}</dt>
                  <dd>{s.modelPath ?? '–'}</dd>
                </>
              )}
              {isLoom ? (
                <>
                  <dt>Preset</dt>
                  <dd>{s.loomPreset || 'The package’s own'}</dd>
                  <dt>Extra arguments</dt>
                  <dd>{s.extraArgs || '–'}</dd>
                  <dt>Model name</dt>
                  <dd>
                    <code>{s.name}</code> <span className="small faint">— other names are accepted too</span>
                  </dd>
                </>
              ) : null}
              {isMedia ? (
                <>
                  <dt>Models</dt>
                  <dd className="mono small">
                    {s.mediaModelsDir ?? '–'}
                    {s.mediaModelsReadOnly ? <span className="faint"> (read-only)</span> : null}
                  </dd>
                  <dt>Data</dt>
                  <dd className="mono small">{s.mediaDataDir ?? '–'}</dd>
                  <dt>Backend</dt>
                  <dd>{s.mediaBackend ?? '–'}</dd>
                  {/* Like a profile's: brought back by the same reconciler after
                      a reboot, and not part of the container itself. */}
                  {media.data?.config?.name === name ? (
                    <>
                      <dt>Autostart</dt>
                      <dd>
                        <CheckboxField
                          label="Start automatically when the box boots"
                          checked={media.data.config.autostart}
                          disabled={mediaAutostart.isPending}
                          onChange={(on) => mediaAutostart.mutate(on)}
                        />
                      </dd>
                    </>
                  ) : null}
                </>
              ) : null}
              {s.mmprojPath ? (
                <>
                  <dt>Vision projector</dt>
                  <dd>{s.mmprojPath}</dd>
                </>
              ) : null}
              {s.specType ? (
                <>
                  <dt>Speculative decoding</dt>
                  <dd>
                    {s.specType}
                    {s.specDraftNMax ? `, ${plural(s.specDraftNMax, 'draft')} per step` : null}
                  </dd>
                  <dt>Draft model</dt>
                  <dd>{s.specDraftModel ?? (s.specType === 'draft-mtp' ? 'Built into the model' : '–')}</dd>
                </>
              ) : null}
              <dt>Image</dt>
              <dd>{s.image ?? '–'}</dd>
              <dt>Host port</dt>
              <dd>
                {hostPortLabel(s)} → {containerPortOf(s)}
              </dd>
              {isRpc || isMedia || isLoom ? null : (
                <>
                  <dt>Context size</dt>
                  <dd>{formatNumber(s.ctxSize)}</dd>
                  <dt>GPU layers</dt>
                  <dd>{s.gpuLayers ?? '–'}</dd>
                  <dt>Threads</dt>
                  <dd>{s.threads ?? '–'}</dd>
                  <dt>Extra arguments</dt>
                  <dd>{s.extraArgs || '–'}</dd>
                </>
              )}
              {s.rpcPeers?.length ? (
                <>
                  <dt>RPC nodes</dt>
                  <dd>
                    {s.rpcPeers.map((peer) => {
                      const probe = health.data?.peers?.find((p) => p.peer === peer)
                      return (
                        <div key={peer} className="row">
                          <span className="mono">{peer}</span>
                          {probe ? <StateBadge state={reachState(probe)} title={probe.reason} /> : null}
                        </div>
                      )
                    })}
                  </dd>
                </>
              ) : null}
              <dt>Created</dt>
              <dd>{formatDate(s.createdAt)}</dd>
              {s.exitCode !== null && s.exitCode !== undefined && !s.running ? (
                <>
                  <dt>Exit code</dt>
                  <dd>{s.exitCode}</dd>
                </>
              ) : null}
            </dl>
            {isLoom ? (
              <SecretField
                value={loomKey}
                revealing={revealKey.isPending}
                onReveal={async () => {
                  try {
                    await revealKey.mutateAsync()
                  } catch {
                    // Reported by the mutation's toast.
                  }
                }}
                hint={loomKey === '' ? 'No API key stored.' : undefined}
              />
            ) : null}
          </Section>

          <Section
            title="Reachability"
            actions={
              <>
                {isRpc && s.running ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={health.isFetching}
                    onClick={() => health.refetch()}
                  >
                    {health.isFetching ? 'Checking…' : 'Check again'}
                  </button>
                ) : null}
                {s.running && health.data ? <StateBadge state={reachState(health.data)} /> : null}
              </>
            }
          >
            {s.running ? (
              <dl className="kv">
                <dt>Endpoint</dt>
                <dd className="mono">{endpointLabel(s)}</dd>
                <dt>Status</dt>
                <dd>{health.data?.status ?? health.data?.reason ?? 'Checking…'}</dd>
                {isMedia && playground?.note ? (
                  <>
                    <dt>Playground</dt>
                    <dd className="small faint">{playground.note}</dd>
                  </>
                ) : null}
                {isMedia && media.data?.container?.name === name && media.data.service ? (
                  <>
                    <dt>Loaded</dt>
                    <dd className="small">
                      {media.data.service.resident
                        ? `${media.data.service.resident.model} / ${media.data.service.resident.profile}`
                        : (media.data.service.error ??
                          'Nothing yet — the first model loads with the first job.')}
                    </dd>
                  </>
                ) : null}
                {isRpc ? (
                  <>
                    <dt>Note</dt>
                    <dd className="small faint">
                      Each check is a TCP connection and shows up in the worker’s log as “Accepted client
                      connection / Client connection closed”, so it is not polled automatically.
                    </dd>
                  </>
                ) : null}
              </dl>
            ) : (
              <p className="muted small">The server is not running.</p>
            )}
          </Section>

          {isRpc ? (
            <Section
              title="Tensor cache"
              actions={
                <>
                  {s.running ? <span className="small faint">Stop the worker first.</span> : null}
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={s.running || !cache.data?.exists || clearCache.isPending}
                    onClick={() => setConfirmClear(true)}
                  >
                    Clear
                  </button>
                </>
              }
            >
              <dl className="kv">
                <dt>Used</dt>
                <dd>
                  {cache.isLoading
                    ? 'Checking…'
                    : cache.isError
                      ? (cache.error?.message ?? 'Unknown')
                      : `${formatBytes(cache.data?.bytes ?? 0)} in ${plural(cache.data?.files ?? 0, 'file')}`}
                </dd>
                <dt>Volume</dt>
                <dd>{cache.data?.volume ?? '–'}</dd>
              </dl>
              <p className="muted small">
                The worker stores every tensor it receives here, so the same model start comes from the local
                disk next time instead of over the network again. Nothing tidies it up — every model ever
                served stays. Clearing it only costs a slower next start.
              </p>
            </Section>
          ) : null}

          {isMedia && media.data ? <MediaAccessCard name={name} status={media.data} /> : null}

          {s.command ? (
            <Section
              className="span-all"
              title="Command in the container"
              description={
                isRpc || isMedia || isLoom
                  ? undefined
                  : 'Comparable to starting it by hand with run-llama-server.sh.'
              }
            >
              <pre className="logbox logbox-sm">{s.command.join(' ')}</pre>
            </Section>
          ) : null}
        </div>
      ) : (
        <div className="empty">Loading…</div>
      )}

      <LogView name={name} />

      {confirmRemove ? (
        <RemoveServerDialog
          name={name}
          busy={remove.isPending}
          onConfirm={() => remove.mutate()}
          onClose={() => setConfirmRemove(false)}
        />
      ) : null}
      {confirmClear ? (
        <ConfirmDialog
          title="Clear tensor cache"
          danger
          confirmLabel="Clear"
          busyLabel="Clearing…"
          busy={clearCache.isPending}
          message={
            <p>
              {formatBytes(cache.data?.bytes ?? 0)} in {plural(cache.data?.files ?? 0, 'file')} are deleted.
              The next start of this worker transfers the weights over the network in full again — that takes
              time, but nothing is lost.
            </p>
          }
          onConfirm={() => clearCache.mutate()}
          onClose={() => setConfirmClear(false)}
        />
      ) : null}
      {profileDraft ? (
        <ProfileDialog
          profile={profileDraft}
          title="Save as profile"
          onClose={() => setProfileDraft(null)}
          onSaved={() => {
            setProfileDraft(null)
            queryClient.invalidateQueries({ queryKey: ['profiles'] })
          }}
        />
      ) : null}
    </>
  )
}
