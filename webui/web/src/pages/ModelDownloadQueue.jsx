import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { JOB_FINISHED_STATUS } from '../../../shared/constants.js'
import { del, get, post, qs } from '../api/client.js'
import { useEventStream } from '../api/sse.js'
import { JobProgress } from '../components/JobProgress.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { TransferProgress } from '../components/TransferProgress.jsx'
import { formatBytes, plural } from '../components/format.js'
import { jobStatus } from '../components/status.js'
import { Section, StateBadge } from '../components/ui.jsx'

/**
 * How each kind of job is worded: the list's title, what its first column
 * holds, and the verbs of its toasts. A conversion is not a download, so it
 * never says "downloaded".
 */
const KIND = {
  'model-download': {
    title: 'Downloads',
    column: 'Repository',
    thing: 'Model',
    noun: 'download',
    done: 'downloaded',
    resumed: 'Download resumed.',
  },
  'media-model-fetch': {
    title: 'Downloads',
    column: 'Model',
    thing: 'Model',
    noun: 'download',
    done: 'downloaded',
    resumed: 'Download resumed.',
  },
  'loom-fetch': {
    title: 'Downloads',
    column: 'Package',
    thing: 'Package',
    noun: 'download',
    done: 'downloaded',
    resumed: 'Download resumed.',
  },
  'loom-convert': {
    title: 'Conversions',
    column: 'Package',
    thing: 'Package',
    noun: 'conversion',
    done: 'converted',
    resumed: 'Conversion restarted.',
  },
}

const capitalise = (s) => s.charAt(0).toUpperCase() + s.slice(1)

/** What a job is about, as its row and its toasts name it. */
function jobName(job) {
  const meta = job.meta ?? {}
  if (job.type === 'loom-convert' && meta.output) return meta.output.split('/').pop()
  return meta.label ?? meta.repo ?? job.title
}

/** The line under the name: how many files, where to, or from what. */
function jobDetail(job) {
  const meta = job.meta ?? {}
  if (job.type === 'loom-convert') return meta.source ? `from ${meta.source}` : null
  return (
    [meta.files ? plural(meta.files, 'file') : null, meta.targetSubdir ? `→ ${meta.targetSubdir}` : null]
      .filter(Boolean)
      .join(' ') || null
  )
}

/**
 * Every download (or conversion) that has not arrived yet — running, waiting,
 * or stopped short.
 *
 * This exists because progress used to live only inside the dialog that started
 * it: closing that dialog left a multi-hour download with nowhere to look. The
 * table is fed by one SSE stream for all jobs rather than one per row, and it is
 * also the only place from which an interrupted job can be picked back up.
 *
 * The job type is a parameter because every model page shows only its own
 * jobs — they write to different directories and mean different things, so
 * mixing them in one table would be misleading. Title and wording follow the
 * type; `title` overrides the title.
 *
 * @param {object} props
 * @param {string} [props.type] job type to list
 * @param {string[]} [props.invalidate] query key to refetch when one finishes
 * @param {(id: string) => string} [props.resumePath] API path that resumes a job
 * @param {string} [props.title]
 */
export function ModelDownloadQueue({
  type = 'model-download',
  invalidate = ['models'],
  resumePath = (id) => `/models/downloads/${id}/resume`,
  title,
}) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [expanded, setExpanded] = useState(null)
  const [pendingCancel, setPendingCancel] = useState(null)
  const kind = KIND[type] ?? KIND['model-download']

  const QUEUE_KEY = ['jobs', type]
  const jobs = useQuery({
    queryKey: QUEUE_KEY,
    queryFn: () => get(`/jobs${qs({ type })}`),
  })

  useEventStream(`/jobs/events${qs({ type })}`, {
    job: (job) => {
      const list = queryClient.getQueryData(QUEUE_KEY)?.jobs ?? []
      const known = list.find((j) => j.id === job.id)
      queryClient.setQueryData(QUEUE_KEY, {
        jobs: known ? list.map((j) => (j.id === job.id ? job : j)) : [job, ...list],
      })

      // Only a transition we actually witnessed is worth reacting to: the
      // stream replays every job on connect, and reporting those again on each
      // reconnect would be noise.
      if (!known || known.status === job.status) return
      if (job.status === 'done') {
        toast.success(`${kind.thing} “${jobName(job)}” ${kind.done}.`)
        queryClient.invalidateQueries({ queryKey: invalidate })
      }
      if (job.status === 'failed')
        toast.error(job.error ?? `${capitalise(kind.noun)} of “${jobName(job)}” failed.`)
    },
    removed: ({ id }) => {
      queryClient.setQueryData(QUEUE_KEY, (prev) => ({
        jobs: (prev?.jobs ?? []).filter((j) => j.id !== id),
      }))
      setExpanded((current) => (current === id ? null : current))
    },
  })

  // Cancelling a running job stops it; on a finished one the same call only
  // drops it from the list (no files are touched), so that needs no question.
  const cancel = useMutation({
    mutationFn: (id) => del(`/jobs/${id}`),
    onSuccess: () => setPendingCancel(null),
    onError: (err) => toast.error(err),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUEUE_KEY }),
  })

  const resume = useMutation({
    mutationFn: (id) => post(resumePath(id)),
    onSuccess: () => toast.success(kind.resumed),
    onError: (err) => toast.error(err),
    onSettled: () => queryClient.invalidateQueries({ queryKey: QUEUE_KEY }),
  })

  // Completed jobs drop out of the queue; the table below lists their result.
  const queue = (jobs.data?.jobs ?? []).filter((job) => job.status !== 'done')
  if (queue.length === 0) return null

  const active = queue.filter((job) => !JOB_FINISHED_STATUS.includes(job.status)).length

  return (
    <Section
      title={title ?? kind.title}
      description={
        active > 0
          ? `${active} active — keeps running when this page is closed.`
          : 'Stopped — “Resume” picks it up again.'
      }
      className="table-wrap"
    >
      <table className="table">
        <thead>
          <tr>
            <th>{kind.column}</th>
            <th>Status</th>
            <th>Progress</th>
            <th className="actions" aria-label="Actions" />
          </tr>
        </thead>
        <tbody>
          {queue.map((job) => (
            <JobRow
              key={job.id}
              job={job}
              kind={kind}
              expanded={expanded === job.id}
              busy={cancel.isPending || resume.isPending}
              onToggle={() => setExpanded((current) => (current === job.id ? null : job.id))}
              onCancel={() =>
                JOB_FINISHED_STATUS.includes(job.status) ? cancel.mutate(job.id) : setPendingCancel(job)
              }
              onResume={() => resume.mutate(job.id)}
            />
          ))}
        </tbody>
      </table>

      {pendingCancel ? (
        <ConfirmDialog
          title={`Cancel ${kind.noun}`}
          message={`The ${kind.noun} of “${jobName(pendingCancel)}” stops. “Resume” in this list starts it again later.`}
          confirmLabel={`Cancel ${kind.noun}`}
          busyLabel="Cancelling…"
          danger
          busy={cancel.isPending}
          onConfirm={() => cancel.mutate(pendingCancel.id)}
          onClose={() => setPendingCancel(null)}
        />
      ) : null}
    </Section>
  )
}

function JobRow({ job, kind, expanded, busy, onToggle, onCancel, onResume }) {
  const finished = JOB_FINISHED_STATUS.includes(job.status)
  const p = job.progress
  const name = jobName(job)
  const detail = jobDetail(job)

  return (
    <>
      <tr>
        <td>
          <strong className="cell-path" title={name}>
            {name}
          </strong>
          {detail ? (
            <span className="cell-path small faint mono" title={detail}>
              {detail}
            </span>
          ) : null}
        </td>
        <td>
          <StateBadge state={jobStatus(job.status, job.type)} />
        </td>
        <td>
          {finished ? (
            <span className="small faint">
              {p?.done != null && p?.total != null
                ? `${formatBytes(p.done)} of ${formatBytes(p.total)}${kind.noun === 'download' ? ' downloaded' : ''}`
                : (job.error ?? '–')}
            </span>
          ) : (
            <TransferProgress job={job} compact />
          )}
        </td>
        <td className="actions">
          <div className="row-end">
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              aria-expanded={expanded}
              onClick={onToggle}
            >
              {expanded ? 'Hide details' : 'Details'}
            </button>
            {finished ? (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={onResume}>
                Resume
              </button>
            ) : null}
            {finished ? (
              <button type="button" className="btn btn-sm" disabled={busy} onClick={onCancel}>
                Discard
              </button>
            ) : (
              <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={onCancel}>
                Cancel
              </button>
            )}
          </div>
        </td>
      </tr>
      {expanded ? (
        <tr>
          <td colSpan={4}>
            <JobProgress jobId={job.id} showProgress={false} cancellable={false} />
          </td>
        </tr>
      ) : null}
    </>
  )
}
