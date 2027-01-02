import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { MEDIA_TASK_LABEL, mediaProfileState } from '../../../shared/media.js'
import { del, get, post } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog, Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, formatDate, formatGB, plural } from '../components/format.js'
import { QueryState } from '../components/ui.jsx'
import { ModelDownloadQueue } from './ModelDownloadQueue.jsx'
import { DeleteSummary } from './models/DeleteSummary.jsx'
import { DiskSummary } from './models/DiskSummary.jsx'

/**
 * The Media API's model tree, as the llama.cpp page shows its own.
 *
 * Only the curated models — image generation and editing, video generation,
 * speech-to-text and speaker diarisation, with their profiles — and only what
 * the image's own registry says about them: which files each profile needs
 * and which are there. Nothing is downloaded unless a download is started and
 * confirmed here; it runs in a throwaway container with the pinned revisions,
 * and the service sees new files without a restart. Deleting works the same
 * way: the image decides which files belong to a profile, keeps those another
 * profile on disk still uses, and the page shows that plan before anything
 * goes.
 *
 * Starting the service itself is on the Servers page, like every container.
 */
export function MediaModels() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(null)
  const [pendingFetch, setPendingFetch] = useState(null)
  const [pendingRemove, setPendingRemove] = useState(null)

  const models = useQuery({
    queryKey: ['media-models'],
    queryFn: () => get('/media/models'),
    retry: false,
  })

  const refresh = useMutation({
    mutationFn: () => post('/media/models/refresh'),
    onSuccess: (data) => {
      queryClient.setQueryData(['media-models'], data)
      toast.success('Model directory rescanned.')
    },
    onError: (err) => toast.error(err),
  })

  const fetchModel = useMutation({
    mutationFn: ({ model, profile }) => post('/media/fetch', { model, profile }),
    onSuccess: () => {
      toast.success('Download started — progress is shown under “Downloads”.')
      setPendingFetch(null)
      queryClient.invalidateQueries({
        queryKey: ['jobs', 'media-model-fetch'],
      })
    },
    onError: (err) => setPendingFetch((p) => (p ? { ...p, error: err.message } : p)),
  })

  const removeModel = useMutation({
    mutationFn: ({ model, profile }) =>
      del(`/media/models/${encodeURIComponent(model)}/profiles/${encodeURIComponent(profile)}`),
    onSuccess: (res) => {
      const { files, partials, bytes } = res.result
      toast.success(
        `${res.label}: ${plural(files.length + partials.length, 'file')} deleted, ${formatBytes(bytes)} freed.`,
      )
      if (res.warning) toast.info(res.warning)
      setPendingRemove(null)
      queryClient.invalidateQueries({ queryKey: ['media-models'] })
    },
    onError: (err) => {
      setPendingRemove((p) => (p ? { ...p, error: err.message } : p))
      queryClient.invalidateQueries({ queryKey: ['media-models'] })
    },
  })

  const data = models.data
  const imageMissing = models.error?.details?.installed === false

  return (
    <>
      <PageHead
        title="Media API models"
        description={
          data ? (
            <>
              Models the Media API uses for image and video generation and speech-to-text, in{' '}
              <code>{data.modelsDir}</code>.
            </>
          ) : (
            'Models the Media API uses for image and video generation and speech-to-text.'
          )
        }
      >
        <button className="btn" type="button" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
          {refresh.isPending ? 'Rescanning…' : 'Rescan'}
        </button>
      </PageHead>

      {data ? (
        <DiskSummary
          prefix={`${
            data.source === 'container'
              ? `Checked in the running container “${data.container}”`
              : 'Checked with the image'
          }, ${formatDate(data.checkedAt)}`}
          disk={data.disk}
          entries={plural((data.models ?? []).length, 'model')}
        />
      ) : null}

      {data?.running ? (
        <div className="alert alert-info small">
          The overview and downloads apply to the saved settings ({data.image}, <code>{data.modelsDir}</code>
          ). The running Media API still uses {data.running.image}, <code>{data.running.modelsDir}</code> —
          recreating it applies the new ones.
        </div>
      ) : null}

      <ModelDownloadQueue
        type="media-model-fetch"
        invalidate={['media-models']}
        resumePath={(id) => `/media/fetch/${id}/resume`}
      />

      {imageMissing ? (
        <div className="alert alert-warn">
          The image <code>{models.error.details.image}</code> is not available locally — without it, there is
          no way to check which models are there. <Link to="/images">Pull it under Images</Link>.
        </div>
      ) : (
        <QueryState
          query={models}
          loading="Checking…"
          isEmpty={(d) => (d.models ?? []).length === 0}
          empty="The image lists none of the curated models. Use “Rescan” to check again."
        >
          <div className="card table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Model / profile</th>
                  <th>Status</th>
                  <th>Tasks</th>
                  <th className="num">Memory (est.)</th>
                  <th className="actions" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {(data?.models ?? []).map((model) => (
                  <ModelRows
                    key={model.id}
                    model={model}
                    open={open}
                    onToggle={(key) => setOpen((cur) => (cur === key ? null : key))}
                    busy={fetchModel.isPending || removeModel.isPending}
                    onFetch={(profile) => setPendingFetch({ model, profile })}
                    onRemove={(profile) => setPendingRemove({ model, profile })}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </QueryState>
      )}

      {pendingFetch ? (
        <ConfirmDialog
          title="Download model"
          confirmLabel="Download"
          busyLabel="Starting…"
          busy={fetchModel.isPending}
          message={
            <div className="stack-sm">
              <p>
                <strong>
                  {pendingFetch.model.label} · {pendingFetch.profile.label}
                </strong>{' '}
                — {plural(pendingFetch.profile.missing?.length ?? 0, 'missing file')} from the pinned Hugging
                Face revisions.
              </p>
              <p className="small muted">
                Large downloads: an image model is around 40 GB, a video model considerably more. Free space
                is checked first; a cancelled download can be resumed.
              </p>
              {pendingFetch.error ? (
                <div className="alert alert-danger small">{pendingFetch.error}</div>
              ) : null}
            </div>
          }
          onConfirm={() =>
            fetchModel.mutate({
              model: pendingFetch.model.id,
              profile: pendingFetch.profile.id,
            })
          }
          onClose={() => setPendingFetch(null)}
        />
      ) : null}

      {pendingRemove ? (
        <RemoveDialog
          model={pendingRemove.model}
          profile={pendingRemove.profile}
          error={pendingRemove.error}
          busy={removeModel.isPending}
          onConfirm={() =>
            removeModel.mutate({
              model: pendingRemove.model.id,
              profile: pendingRemove.profile.id,
            })
          }
          onClose={() => setPendingRemove(null)}
        />
      ) : null}
    </>
  )
}

function ModelRows({ model, open, onToggle, busy, onFetch, onRemove }) {
  return (
    <>
      <tr>
        <td colSpan={5}>
          <strong>{model.label}</strong> <span className="small faint">{model.description}</span>
          {model.license ? <div className="small faint">Licence: {model.license}</div> : null}
        </td>
      </tr>
      {model.profiles.map((profile) => {
        const key = `${model.id}/${profile.id}`
        return (
          <ProfileRow
            key={key}
            profile={profile}
            state={mediaProfileState(profile)}
            expanded={open === key}
            onToggle={() => onToggle(key)}
            busy={busy}
            onFetch={() => onFetch(profile)}
            onRemove={() => onRemove(profile)}
          />
        )
      })}
    </>
  )
}

/**
 * Whether a profile has anything on disk worth a delete button. Images from
 * before `media-api-models remove` report neither field; there a ready or
 * partial profile gets the button and the server explains if the image is too old.
 */
function canOfferRemove(profile, state) {
  if (profile.removable !== undefined) return profile.removable || Boolean(profile.shared_with?.length)
  return state.key === 'ready' || state.key === 'partial'
}

function ProfileRow({ profile, state, expanded, onToggle, busy, onFetch, onRemove }) {
  const shared = profile.shared_with ?? []
  const noSource = profile.downloadable === false
  const allShared = profile.removable === false
  return (
    <>
      <tr>
        <td className="indent">
          {profile.label}
          {profile.default ? (
            <>
              {' '}
              <span className="badge badge-info">Default</span>
            </>
          ) : null}
          <div className="small faint mono">{profile.id}</div>
        </td>
        <td>
          <span className={`badge ${state.badge}`}>{state.label}</span>
          {profile.missing?.length ? (
            <div className="small faint">{plural(profile.missing.length, 'file')} missing</div>
          ) : null}
        </td>
        <td className="small">
          {profile.tasks.map((t) => (
            <span
              key={t}
              className={`badge ${profile.tasks_available?.[t] ? 'badge-ok' : ''}`}
              title={profile.tasks_available?.[t] ? 'Ready' : 'Files missing'}
            >
              {MEDIA_TASK_LABEL[t] ?? t}
            </span>
          ))}
        </td>
        <td className="num">{formatGB(profile.estimated_memory_gb || null)}</td>
        <td className="actions">
          <div className="row-end">
            {profile.missing?.length ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-expanded={expanded}
                onClick={onToggle}
              >
                {expanded ? 'Hide details' : 'Details'}
              </button>
            ) : null}
            {/* Not supported: the image cannot run it, so there is nothing to download it for. */}
            {!profile.available && state.key !== 'unsupported' ? (
              <>
                {noSource ? <span className="small faint">No download source</span> : null}
                <button type="button" className="btn btn-sm" disabled={busy || noSource} onClick={onFetch}>
                  Download
                </button>
              </>
            ) : null}
            {canOfferRemove(profile, state) ? (
              <>
                {allShared ? <span className="small faint">Also used by {shared.join(', ')}</span> : null}
                <button
                  type="button"
                  className="btn btn-sm btn-danger"
                  disabled={busy || allShared}
                  title={
                    profile.removable_bytes
                      ? `Frees about ${formatBytes(profile.removable_bytes)}`
                      : undefined
                  }
                  onClick={onRemove}
                >
                  Delete
                </button>
              </>
            ) : null}
          </div>
        </td>
      </tr>
      {expanded ? (
        <tr>
          <td colSpan={5} className="small">
            {profile.description ? <p className="faint">{profile.description}</p> : null}
            <div className="faint">Missing:</div>
            <ul className="list-plain mono">
              {profile.missing.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  )
}

/**
 * The confirmation for a deletion, with the image's own dry run: what goes,
 * what stays because another profile uses it, and whether the running
 * service or a download stands in the way.
 *
 * A Modal rather than ConfirmDialog: the button must stay disabled while the
 * plan loads or something blocks it, without claiming "Deleting…".
 */
function RemoveDialog({ model, profile, error, busy, onConfirm, onClose }) {
  const plan = useQuery({
    queryKey: ['media-removal', model.id, profile.id],
    queryFn: () =>
      get(`/media/models/${encodeURIComponent(model.id)}/profiles/${encodeURIComponent(profile.id)}/removal`),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })
  const data = plan.data
  const files = data ? [...data.plan.files, ...data.plan.partials] : []
  const keptBy = new Map()
  for (const k of data?.plan.kept ?? []) {
    for (const user of k.used_by) keptBy.set(user, (keptBy.get(user) ?? 0) + 1)
  }
  const blocked = plan.isError ? plan.error.message : data?.blocked
  const nothing = data && files.length === 0
  const name = `${model.label} · ${profile.label}`

  return (
    <Modal
      title="Delete model"
      onClose={busy ? () => {} : onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onConfirm}
            disabled={busy || !data || Boolean(blocked) || Boolean(nothing)}
          >
            {busy ? 'Deleting…' : 'Delete'}
          </button>
        </>
      }
    >
      {plan.isLoading ? (
        <div className="stack-sm">
          <p>
            <strong>{name}</strong>
          </p>
          <p className="small faint">Checking which files belong to it…</p>
        </div>
      ) : nothing ? (
        <div className="stack-sm">
          <p>
            <strong>{name}</strong>
          </p>
          <p className="small">Nothing to delete — another profile still uses all of it.</p>
        </div>
      ) : (
        <DeleteSummary name={name} files={data ? files.length : undefined} bytes={data?.plan.bytes}>
          {data?.plan.partials.length ? (
            <p className="small muted">Including {plural(data.plan.partials.length, 'partial download')}.</p>
          ) : null}
          {files.length ? (
            <details className="small">
              <summary>Files</summary>
              <ul className="list-plain mono">
                {files.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </details>
          ) : null}
        </DeleteSummary>
      )}
      <div className="stack-sm mt-3">
        {keptBy.size ? (
          <p className="small muted">
            Kept because they are still needed:{' '}
            {[...keptBy].map(([user, n]) => `${plural(n, 'file')} of ${user}`).join(', ')}.
          </p>
        ) : null}
        {data?.plan.skipped.length ? (
          <p className="small muted">
            Left alone (outside the model directory, or a link):{' '}
            {data.plan.skipped.map((s) => s.path).join(', ')}.
          </p>
        ) : null}
        {data?.warning ? <div className="alert alert-warn small">{data.warning}</div> : null}
        {blocked ? <div className="alert alert-danger small">{blocked}</div> : null}
        {error ? <div className="alert alert-danger small">{error}</div> : null}
      </div>
    </Modal>
  )
}
