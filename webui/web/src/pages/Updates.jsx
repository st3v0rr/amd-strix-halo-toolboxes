import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { get, post } from '../api/client.js'
import { JobProgress } from '../components/JobProgress.jsx'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatDate, plural } from '../components/format.js'
import { QueryState, Section } from '../components/ui.jsx'
import { useReloadAfterRestart } from './system/useReloadAfterRestart.js'

export function Updates() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [jobId, setJobId] = useState(null)
  const [confirming, setConfirming] = useState(false)
  // The commit the page was served from when the update started; the update
  // is over once /version reports a different one.
  const [shaBefore, setShaBefore] = useState(null)
  // When this page last fetched from the remote. GET /updates/app compares
  // against whatever was fetched last, whenever that was, so only a check
  // made here (or a time the server reports) counts as "last checked".
  const [checkedAt, setCheckedAt] = useState(null)

  const status = useQuery({
    queryKey: ['update-status'],
    queryFn: () => get('/updates/app'),
  })
  const version = useQuery({
    queryKey: ['version'],
    queryFn: () => get('/version'),
  })

  const check = useMutation({
    mutationFn: () => post('/updates/app/check'),
    onSuccess: (data) => {
      queryClient.setQueryData(['update-status'], (old) => ({
        ...old,
        ...data,
      }))
      setCheckedAt(data.checkedAt ?? new Date().toISOString())
      toast.success(
        data.behind > 0
          ? `Update available: ${plural(data.behind, 'new commit')}.`
          : 'No updates — the app is up to date.',
      )
    },
    onError: (err) => toast.error(err),
  })

  const apply = useMutation({
    mutationFn: () => post('/updates/app/apply'),
    onSuccess: (data) => {
      setShaBefore(version.data?.sha ?? null)
      setJobId(data.jobId)
      setConfirming(false)
      toast.info('Update started — the page reloads once the service is back.')
    },
    onError: (err) => toast.error(err),
  })

  const waiting = Boolean(jobId && shaBefore)
  const { timedOut } = useReloadAfterRestart(
    async () => {
      const fresh = await get('/version')
      return Boolean(fresh.sha && fresh.sha !== shaBefore)
    },
    { active: waiting, intervalMs: 3000 },
  )

  const s = status.data
  const lastChecked = s?.checkedAt ?? checkedAt

  return (
    <>
      <PageHead title="Updates" description="New commits in the repository, and updating the app to them.">
        <button className="btn" type="button" onClick={() => check.mutate()} disabled={check.isPending}>
          {check.isPending ? 'Checking…' : 'Check for updates'}
        </button>
      </PageHead>

      <QueryState query={status}>
        <Section
          title="Current version"
          actions={
            s?.behind > 0 ? (
              <span className="badge badge-info">{plural(s.behind, 'commit')} behind</span>
            ) : (
              <span className="badge badge-ok">Up to date</span>
            )
          }
        >
          <dl className="kv">
            <dt>Commit</dt>
            <dd>{version.data?.shortSha ?? '–'}</dd>
            <dt>Branch</dt>
            <dd>{s?.branch ?? version.data?.branch ?? '–'}</dd>
            {lastChecked ? (
              <>
                <dt>Last checked</dt>
                <dd>{formatDate(lastChecked)}</dd>
              </>
            ) : null}
          </dl>
        </Section>

        {s?.dirty ? (
          <div className="alert alert-warn">
            <strong>The repository has local changes.</strong> Updates are refused so those changes are not
            lost.
            <ul className="small mono">
              {s.dirtyFiles.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </div>
        ) : null}

        {s?.commits?.length ? (
          <Section
            title="New commits"
            actions={
              s.canUpdate ? (
                <button
                  className="btn btn-primary"
                  type="button"
                  onClick={() => setConfirming(true)}
                  disabled={apply.isPending || Boolean(jobId)}
                >
                  {jobId ? 'Updating…' : 'Apply update'}
                </button>
              ) : null
            }
          >
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Commit</th>
                    <th>Description</th>
                    <th>Author</th>
                    <th>Date</th>
                  </tr>
                </thead>
                <tbody>
                  {s.commits.map((commit) => (
                    <tr key={commit.sha}>
                      <td className="mono small">{commit.shortSha}</td>
                      <td>{commit.subject}</td>
                      <td className="small faint nowrap">{commit.author}</td>
                      <td className="small faint nowrap">{formatDate(commit.date)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="small faint">
              {s.needsInstall || s.needsBuild
                ? `This update needs ${[s.needsInstall && 'npm ci', s.needsBuild && 'a frontend build']
                    .filter(Boolean)
                    .join(' and ')}. The service restarts afterwards.`
                : 'No dependencies or frontend files changed — the update is quick.'}
            </p>
          </Section>
        ) : s && !s.dirty ? (
          <div className="empty">No new commits.</div>
        ) : null}
      </QueryState>

      {jobId ? (
        <Section
          title="Update progress"
          description="The service restarts shortly. The page reloads by itself once it answers again."
        >
          <JobProgress
            jobId={jobId}
            onFinished={(job) => {
              // A failed update leaves the old commit in place, so /version
              // would never change; stop waiting for it.
              if (job.status !== 'done') setShaBefore(null)
            }}
          />
          {timedOut ? (
            <div className="alert alert-warn small">
              The service has not come back with a new version yet. Reload the page to see its current state.
            </div>
          ) : null}
        </Section>
      ) : null}

      {s?.lastLog ? (
        <Section
          title="Last update"
          description={formatDate(s.lastLog.at)}
          actions={
            <span
              className={`badge ${s.lastLog.failed ? 'badge-danger' : s.lastLog.succeeded ? 'badge-ok' : ''}`}
            >
              {s.lastLog.failed ? 'Failed' : s.lastLog.succeeded ? 'Succeeded' : 'Unknown'}
            </span>
          }
        >
          <pre className="logbox logbox-sm">{s.lastLog.lines.join('\n')}</pre>
        </Section>
      ) : null}

      {confirming ? (
        <ConfirmDialog
          title="Apply update"
          danger
          confirmLabel="Apply"
          busyLabel="Applying…"
          busy={apply.isPending}
          message={
            <div className="stack-sm">
              <p>Update to {plural(s?.behind ?? 0, 'new commit')} and restart the service?</p>
              <p className="small muted">
                Running jobs such as downloads are interrupted; downloads can be resumed afterwards. Running
                servers keep running.
              </p>
            </div>
          }
          onConfirm={() => apply.mutate()}
          onClose={() => setConfirming(false)}
        />
      ) : null}
    </>
  )
}
