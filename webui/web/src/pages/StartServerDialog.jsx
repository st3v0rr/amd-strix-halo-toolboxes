import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import { get } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { StartNotice, useStartNotice } from '../components/StartNotice.jsx'
import { ServerFields } from './servers/ServerFields.jsx'
import {
  serverForm,
  serverFormErrors,
  serverFormReady,
  startBody,
  suggestName,
} from './servers/serverForm.js'
import { useStartServer } from './servers/useStartServer.js'

const DEFAULT_NAME = 'llamacpp-server'

/**
 * Start a llama-server or a Loom server.
 *
 * @param {object} props
 * @param {() => void} props.onClose
 * @param {object} [props.initial] prefilled fields, e.g. the model a models
 *   page started from; the saved defaults fill in only what it leaves out
 */
export function StartServerDialog({ onClose, initial }) {
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => get('/settings'),
  })
  const [form, setForm] = useState(() => {
    const f = serverForm({ name: DEFAULT_NAME, ...initial })
    return initial?.name ? f : { ...f, name: suggestName(f, f.modelPath) }
  })
  const { start, conflictName, clearConflict, replace, setReplace } = useStartServer({
    kind: 'server',
    onClose,
  })

  // Seed from the saved defaults once they arrive, without clobbering edits
  // or what `initial` set.
  const [seeded, setSeeded] = useState(false)
  useEffect(() => {
    const s = settings.data?.settings
    if (!s || seeded) return
    setSeeded(true)
    const from = initial ?? {}
    setForm((f) => ({
      ...f,
      // A switch to Loom before the settings arrived keeps its image.
      image: 'image' in from || f.engine === 'loom' ? f.image : s.defaultImage,
      ctxSize: 'ctxSize' in from ? f.ctxSize : s.defaultCtxSize,
      gpuLayers: 'gpuLayers' in from ? f.gpuLayers : s.defaultGpuLayers,
      threads: 'threads' in from ? f.threads : s.defaultThreads,
    }))
  }, [settings.data, initial, seeded])

  const change = (patch) => {
    setForm((f) => ({ ...f, ...patch }))
    clearConflict()
  }

  const errors = serverFormErrors(form)
  const notice = useStartNotice({
    role: 'server',
    port: form.port,
    name: form.name,
  })

  function submit(event) {
    event.preventDefault()
    if (!serverFormReady(form) || notice.portTakenBy) return
    start.mutate(startBody(form, replace))
  }

  return (
    <Modal
      title="Start server"
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={start.isPending}>
            Cancel
          </button>
          <button
            type="submit"
            form="start-server-form"
            className="btn btn-primary"
            disabled={start.isPending || !serverFormReady(form) || Boolean(notice.portTakenBy)}
          >
            {start.isPending ? 'Starting…' : 'Start'}
          </button>
        </>
      }
    >
      <form id="start-server-form" className="stack" onSubmit={submit}>
        <StartNotice
          notice={notice}
          port={form.port}
          conflictName={conflictName}
          replace={replace}
          onReplace={setReplace}
          onClose={onClose}
        />
        <ServerFields form={form} onChange={change} errors={errors} />
      </form>
    </Modal>
  )
}
