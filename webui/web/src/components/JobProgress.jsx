import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { JOB_FINISHED_STATUS } from '../../../shared/constants.js'
import { del, get } from '../api/client.js'
import { useEventStream } from '../api/sse.js'
import { ConfirmDialog } from './Modal.jsx'
import { useToast } from './Toast.jsx'
import { TransferProgress } from './TransferProgress.jsx'
import { jobStatus } from './status.js'
import { StateBadge } from './ui.jsx'

/**
 * Live view of a single job: progress bar, rate, ETA, and the raw output
 * behind a disclosure. `showProgress={false}` where the bar is already on
 * screen (the download table's detail row); `cancellable={false}` where the
 * surrounding list has its own "Cancel".
 */
export function JobProgress({ jobId, onFinished, showProgress = true, cancellable = true }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [progress, setProgress] = useState(null)
  const [status, setStatus] = useState(null)
  const [lines, setLines] = useState([])
  const [showLog, setShowLog] = useState(false)
  const [confirming, setConfirming] = useState(false)

  const initial = useQuery({
    queryKey: ['job', jobId],
    queryFn: () => get(`/jobs/${jobId}`),
    enabled: Boolean(jobId),
    staleTime: Infinity,
  })

  const cancel = useMutation({
    mutationFn: () => del(`/jobs/${jobId}`),
    onSuccess: () => setConfirming(false),
    onError: (err) => toast.error(err),
  })

  useEventStream(jobId ? `/jobs/${jobId}/events` : null, {
    progress: (data) => setProgress(data),
    status: (data) => {
      setStatus(data)
      if (['done', 'failed', 'cancelled'].includes(data.status)) {
        queryClient.invalidateQueries({ queryKey: ['models'] })
        queryClient.invalidateQueries({ queryKey: ['images'] })
        onFinished?.(data)
      }
    },
    log: (data) => setLines((prev) => [...prev.slice(-400), data.line]),
    message: (data) => setStatus((s) => (s ? { ...s, message: data.message } : s)),
  })

  const job = status ?? initial.data?.job
  const p = progress ?? job?.progress
  if (!job) return <div className="small muted">Loading…</div>

  const finished = JOB_FINISHED_STATUS.includes(job.status)

  return (
    <div className="stack-sm">
      <div className="row-between">
        <span className="truncate">{job.title}</span>
        <StateBadge state={jobStatus(job.status, job.type)} />
      </div>

      {!finished && showProgress ? <TransferProgress job={job} progress={p} /> : null}

      {job.error ? <div className="alert alert-danger small">{job.error}</div> : null}

      <div className="row">
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          aria-expanded={showLog}
          onClick={() => setShowLog((v) => !v)}
        >
          {showLog ? 'Hide output' : 'Show output'}
        </button>
        {!finished && cancellable ? (
          <button type="button" className="btn btn-sm btn-danger" onClick={() => setConfirming(true)}>
            Cancel
          </button>
        ) : null}
      </div>

      {showLog ? (
        <pre className="logbox logbox-sm">
          {(initial.data?.logs ?? [])
            .map((e) => e.value)
            .concat(lines)
            .join('\n') || 'No output yet.'}
        </pre>
      ) : null}

      {confirming ? (
        <ConfirmDialog
          title="Cancel job"
          message={`“${job.title}” stops before it is finished.`}
          confirmLabel="Cancel job"
          busyLabel="Cancelling…"
          danger
          busy={cancel.isPending}
          onConfirm={() => cancel.mutate()}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </div>
  )
}
