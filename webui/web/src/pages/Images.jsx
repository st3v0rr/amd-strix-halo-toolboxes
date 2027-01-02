import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { del, get, post, qs } from '../api/client.js'
import { JobProgress } from '../components/JobProgress.jsx'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog, Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { formatBytes, formatDate, plural, shortImage } from '../components/format.js'
import { QueryState, Section } from '../components/ui.jsx'

/**
 * The repository publishes three unrelated kinds of software under one Docker
 * Hub repository, so each card says which kind it is. llama-server images
 * carry no badge; they are the default.
 */
const KIND_BADGE = { media: 'Media API', loom: 'Loom' }

export function Images() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [pullJob, setPullJob] = useState(null)
  const [removing, setRemoving] = useState(null)

  const images = useQuery({
    queryKey: ['images'],
    queryFn: () => get('/images'),
  })

  const check = useMutation({
    mutationFn: () => post('/images/check-updates'),
    onSuccess: (data) => {
      queryClient.setQueryData(['images'], { images: data.images })
      if (data.rateLimited) {
        toast.info('Docker Hub is rate-limiting requests — checks pause for 24 hours.')
        return
      }
      const count = (data.images ?? []).filter((i) => i.updateAvailable).length
      toast.success(
        count > 0
          ? `Images checked: ${plural(count, 'image')} with an update.`
          : 'Images checked: all up to date.',
      )
    },
    onError: (err) => toast.error(err),
  })

  const pull = useMutation({
    mutationFn: (ref) => post('/images/pull', { ref }),
    onSuccess: (data, ref) => setPullJob({ id: data.jobId, ref }),
    onError: (err) => toast.error(err),
  })

  const remove = useMutation({
    mutationFn: (ref) => del(`/images${qs({ ref })}`),
    onSuccess: (_data, ref) => {
      toast.success(`Image ${shortImage(ref)} removed.`)
      setRemoving(null)
      queryClient.invalidateQueries({ queryKey: ['images'] })
    },
    onError: (err) => toast.error(err),
  })

  const list = images.data?.images ?? []
  const updates = list.filter((i) => i.updateAvailable).length

  return (
    <>
      <PageHead
        title="Images"
        description="The container images this repository publishes: llama-server, Loom and the Media API. Checking compares digests without downloading anything."
      >
        <button className="btn" type="button" onClick={() => check.mutate()} disabled={check.isPending}>
          {check.isPending ? 'Checking…' : 'Check images'}
        </button>
      </PageHead>

      {updates > 0 ? (
        <div className="alert alert-info small">
          A newer build is available for {plural(updates, 'image')}. A pull only affects a server once that
          server is recreated.
        </div>
      ) : null}

      <QueryState query={images} isEmpty={(data) => !data.images?.length} empty="No images in the catalog.">
        <div className="card-grid">
          {list.map((image) => (
            <ImageCard
              key={image.ref}
              image={image}
              pulling={pull.isPending}
              onPull={() => pull.mutate(image.ref)}
              onRemove={() => setRemoving(image)}
            />
          ))}
        </div>
      </QueryState>

      {removing ? (
        <ConfirmDialog
          title="Remove image"
          danger
          confirmLabel="Remove"
          busyLabel="Removing…"
          busy={remove.isPending}
          message={`Remove image ${removing.tag}? It can be pulled again at any time.`}
          onConfirm={() => remove.mutate(removing.ref)}
          onClose={() => setRemoving(null)}
        />
      ) : null}

      {pullJob ? (
        <Modal
          title={`Pulling image ${shortImage(pullJob.ref)}…`}
          onClose={() => setPullJob(null)}
          footer={
            <button type="button" className="btn" onClick={() => setPullJob(null)}>
              Close
            </button>
          }
        >
          <JobProgress
            jobId={pullJob.id}
            onFinished={(job) => {
              queryClient.invalidateQueries({ queryKey: ['images'] })
              if (job.status === 'done') toast.success(`Image ${shortImage(pullJob.ref)} pulled.`)
              if (job.status === 'failed') toast.error(job.error ?? 'Pull failed.')
            }}
          />
        </Modal>
      ) : null}
    </>
  )
}

function ImageCard({ image, pulling, onPull, onRemove }) {
  const inUse = image.usedBy.length > 0
  return (
    <Section
      title={
        <>
          {image.tag}
          {KIND_BADGE[image.kind] ? (
            <>
              {' '}
              <span className="badge badge-info">{KIND_BADGE[image.kind]}</span>
            </>
          ) : null}
        </>
      }
      actions={
        image.updateAvailable ? (
          <span className="badge badge-info">Update available</span>
        ) : image.installed ? (
          <span className="badge badge-ok">Up to date</span>
        ) : (
          <span className="badge">Not pulled</span>
        )
      }
    >
      {image.description ? <p className="small muted">{image.description}</p> : null}

      <dl className="kv small">
        {image.installed ? (
          <>
            <dt>Size</dt>
            <dd>{formatBytes(image.sizeBytes)}</dd>
            <dt>Pulled</dt>
            <dd>{formatDate(image.createdAt)}</dd>
          </>
        ) : null}
        {image.newestBuildAt ? (
          <>
            <dt>Newest build</dt>
            <dd>{formatDate(image.newestBuildAt)}</dd>
          </>
        ) : null}
        <dt>Last checked</dt>
        <dd>{image.remoteCheckedAt ? formatDate(image.remoteCheckedAt) : 'Never'}</dd>
      </dl>

      <div className="row wrap">
        <button
          type="button"
          className={`btn btn-sm${image.updateAvailable || !image.installed ? ' btn-primary' : ''}`}
          disabled={pulling}
          onClick={onPull}
        >
          {image.installed ? 'Pull again' : 'Pull'}
        </button>
        {image.installed ? (
          <button type="button" className="btn btn-sm btn-danger" disabled={inUse} onClick={onRemove}>
            Remove
          </button>
        ) : null}
        {inUse ? (
          <span className="small faint">In use by {image.usedBy.map((name) => `“${name}”`).join(', ')}.</span>
        ) : null}
      </div>
    </Section>
  )
}
