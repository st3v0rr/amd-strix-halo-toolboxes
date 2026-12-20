import { useEffect, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { get, post } from '../api/client.js'
import { normalizeRpcPeers } from '../../../shared/rpc.js'
import { ImageSelect } from '../components/ImageSelect.jsx'
import { EngineSwitch, LoomPackagePicker } from '../components/LoomPackage.jsx'
import { Modal } from '../components/Modal.jsx'
import { ModelPicker } from '../components/ModelPicker.jsx'
import { StartNotice, useStartNotice } from '../components/StartNotice.jsx'
import { ProjectorPicker } from '../components/ProjectorPicker.jsx'
import { SpeculativePicker } from '../components/SpeculativePicker.jsx'
import { ContextPicker, VramEstimate } from '../components/VramEstimate.jsx'
import { useToast } from '../components/Toast.jsx'

const IMAGE_REPO = 'docker.io/st3v0rr/amd-strix-halo-toolboxes'

export function StartServerDialog({ onClose, initial }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => get('/settings') })
  // Only used to check the estimate against the machine's real GTT budget;
  // absent (on a dev machine without amdgpu) it simply hides the comparison.
  const system = useQuery({
    queryKey: ['system'],
    queryFn: () => get('/system'),
    retry: false,
    staleTime: 60_000,
  })

  const [form, setForm] = useState({
    engine: 'llama',
    loomPreset: '',
    name: 'llamacpp-server',
    image: `${IMAGE_REPO}:vulkan-radv`,
    modelPath: '',
    mmprojPath: '',
    specType: '',
    specDraftModel: '',
    specDraftNMax: null,
    port: 11434,
    ctxSize: 65536,
    gpuLayers: 999,
    threads: 12,
    apiKey: '',
    extraArgs: '',
    ...initial,
  })
  const [replace, setReplace] = useState(false)
  const [conflictName, setConflictName] = useState(null)
  // Kept as raw text so typing a partial address does not get rewritten under
  // the cursor; it is only normalised on submit.
  const [peerText, setPeerText] = useState(
    Array.isArray(initial?.rpcPeers) ? initial.rpcPeers.join('\n') : '',
  )
  const { peers: rpcPeers, invalid: invalidPeers } = normalizeRpcPeers(peerText)

  // Seed from the saved defaults once they arrive, without clobbering edits.
  useEffect(() => {
    const s = settings.data?.settings
    if (!s || initial) return
    setForm((f) => ({
      ...f,
      // A switch to Loom before the settings arrived keeps its image.
      image: f.engine === 'loom' ? f.image : s.defaultImage,
      ctxSize: s.defaultCtxSize,
      gpuLayers: s.defaultGpuLayers,
      threads: s.defaultThreads,
    }))
  }, [settings.data, initial])

  const start = useMutation({
    mutationFn: (body) => post('/servers', body),
    onSuccess: (result) => {
      toast.success(`Server '${result.name}' gestartet.`)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
      onClose()
    },
    onError: (err) => {
      if (err.code === 'conflict' && err.details?.existing) {
        setConflictName(err.details.existing)
      } else {
        toast.error(err)
      }
    },
  })

  const isLoom = form.engine === 'loom'
  // The image follows the engine, and the model with it: a GGUF is no Loom
  // package and a package no GGUF.
  const switchEngine = (engine) =>
    setForm((f) =>
      f.engine === engine
        ? f
        : {
            ...f,
            engine,
            image:
              engine === 'loom' ? `${IMAGE_REPO}:loom` : (settings.data?.settings?.defaultImage ?? `${IMAGE_REPO}:vulkan-radv`),
            modelPath: '',
            loomPreset: '',
          },
    )

  const set = (key) => (e) => {
    const value = e.target.type === 'number' ? Number(e.target.value) : e.target.value
    setForm((f) => ({ ...f, [key]: value }))
    setConflictName(null)
  }

  function submit(event) {
    event.preventDefault()
    if (isLoom) {
      // Loom takes none of the llama-server fields; sending them would only be
      // refused by the server's schema for Loom.
      const body = { engine: 'loom', name: form.name, image: form.image, modelPath: form.modelPath, port: form.port, replace }
      if (form.apiKey) body.apiKey = form.apiKey
      if (form.loomPreset) body.loomPreset = form.loomPreset
      if (form.extraArgs) body.extraArgs = form.extraArgs
      start.mutate(body)
      return
    }
    const { engine: _engine, loomPreset: _preset, nameTouched: _touched, ...rest } = form
    const body = { ...rest, replace }
    if (!body.apiKey) delete body.apiKey
    if (!body.extraArgs) delete body.extraArgs
    if (!body.mmprojPath) delete body.mmprojPath
    if (!body.specType) {
      delete body.specType
      delete body.specDraftModel
      delete body.specDraftNMax
    }
    if (body.specDraftNMax == null) delete body.specDraftNMax
    if (rpcPeers.length) body.rpcPeers = rpcPeers
    start.mutate(body)
  }

  const allowCustom = settings.data?.settings?.allowCustomImages
  const notice = useStartNotice({ role: 'server', port: form.port, name: form.name })

  return (
    <Modal
      title="Server starten"
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={start.isPending}>
            Abbrechen
          </button>
          <button
            type="submit"
            form="start-server-form"
            className="btn btn-primary"
            disabled={start.isPending || !form.modelPath || !form.name || Boolean(notice.portTakenBy)}
          >
            {start.isPending ? 'Startet …' : 'Starten'}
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

        <EngineSwitch value={form.engine} onChange={switchEngine} />

        {isLoom ? (
          <div className="field">
            <label>Loom-Paket</label>
            <LoomPackagePicker
              value={form.modelPath}
              preset={form.loomPreset}
              onChange={(patch) =>
                setForm((f) => {
                  const next = { ...f, ...patch }
                  if (patch.modelPath && !f.nameTouched) {
                    next.name = (patch.modelPath.split('/').pop() ?? f.name)
                      .replace(/[^A-Za-z0-9._-]/g, '-')
                      .slice(0, 63)
                  }
                  return next
                })
              }
            />
          </div>
        ) : (
          <div className="field">
            <label>Modell</label>
            <ModelPicker
              value={form.modelPath}
              onChange={(modelPath) => {
                // Default the container name to the model's folder, which is the
                // name the user thinks in — still editable below.
                const suggested = modelPath.split('/')[0]?.replace(/[^A-Za-z0-9._-]/g, '-')
                setForm((f) => ({
                  ...f,
                  modelPath,
                  name: f.nameTouched ? f.name : (suggested || f.name).slice(0, 63),
                }))
              }}
            />
            {form.modelPath ? <p className="small mono faint">{form.modelPath}</p> : null}
          </div>
        )}

        {isLoom ? null : (
          <>
            <ProjectorPicker
              modelPath={form.modelPath}
              value={form.mmprojPath}
              onChange={(mmprojPath) => setForm((f) => ({ ...f, mmprojPath }))}
            />

            <SpeculativePicker
              specType={form.specType}
              specDraftModel={form.specDraftModel}
              specDraftNMax={form.specDraftNMax}
              onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
            />

            <VramEstimate
              modelPath={form.modelPath}
              gttTotal={system.data?.gpu?.gttTotal ?? null}
              onPick={(ctxSize) => setForm((f) => ({ ...f, ctxSize }))}
            />
          </>
        )}

        <div className="form-grid">
          <div className="field">
            <label htmlFor="name">Containername</label>
            <input
              id="name"
              type="text"
              required
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value, nameTouched: true }))}
            />
          </div>
          <div className="field">
            <label htmlFor="port">Host-Port</label>
            <input id="port" type="number" required value={form.port} onChange={set('port')} />
            <span className="hint">Im Container immer 11434.</span>
          </div>
        </div>
        {isLoom ? (
          <p className="hint">
            Loom kann kein <code>stop</code>, keine JSON-Schema-Ausgabe, keine Logprobs und kein{' '}
            <code>/v1/messages</code>. Clients, die das brauchen, bleiben auf llama.cpp.
          </p>
        ) : null}

        <div className="field">
          <label htmlFor="image">Image</label>
          {allowCustom ? (
            <input id="image" type="text" value={form.image} onChange={set('image')} />
          ) : (
            <ImageSelect id="image" kind={form.engine} value={form.image} onChange={set('image')} />
          )}
        </div>

        {isLoom ? null : (
          <>
            <div className="form-grid">
              <ContextPicker
                modelPath={form.modelPath}
                value={form.ctxSize}
                gttTotal={system.data?.gpu?.gttTotal ?? null}
                onChange={(ctxSize) => setForm((f) => ({ ...f, ctxSize }))}
              />
              <div className="field">
                <label htmlFor="gpuLayers">GPU Layers</label>
                <input id="gpuLayers" type="number" value={form.gpuLayers} onChange={set('gpuLayers')} />
              </div>
              <div className="field">
                <label htmlFor="threads">Threads</label>
                <input id="threads" type="number" value={form.threads} onChange={set('threads')} />
              </div>
            </div>

            <div className="field">
              <label htmlFor="rpcPeers">RPC-Knoten (optional)</label>
              <textarea
                id="rpcPeers"
                rows={3}
                placeholder={'192.168.100.11\n192.168.100.12'}
                value={peerText}
                onChange={(e) => setPeerText(e.target.value)}
              />
              <span className="hint">
                Eine Adresse pro Zeile. Ohne Port wird 50052 angenommen. Auf jedem dieser Rechner muss
                vorher ein RPC-Worker laufen — die Knoten werden vor dem Start geprüft. Alle Knoten
                müssen denselben Image-Build fahren wie dieser hier.
              </span>
              {invalidPeers.length ? (
                <span className="hint" style={{ color: 'var(--danger)' }}>
                  Unlesbar: {invalidPeers.join(', ')}
                </span>
              ) : null}
              {rpcPeers.length ? (
                <span className="hint">
                  {rpcPeers.length} Knoten: <code>{rpcPeers.join(', ')}</code>
                </span>
              ) : null}
            </div>
          </>
        )}

        <div className="field">
          <label htmlFor="apiKey">API-Key</label>
          <input
            id="apiKey"
            type="text"
            placeholder="leer lassen für einen zufälligen Key"
            value={form.apiKey}
            onChange={set('apiKey')}
          />
        </div>

        <div className="field">
          <label htmlFor="extraArgs">{isLoom ? 'Zusätzliche loom-serve-Argumente' : 'Zusätzliche llama-server-Argumente'}</label>
          <input
            id="extraArgs"
            type="text"
            placeholder={isLoom ? 'normalerweise leer' : 'leer lassen für die automatische Erkennung'}
            value={form.extraArgs}
            onChange={set('extraArgs')}
          />
          {isLoom ? null : (
            <span className="hint">
              Leer bedeutet: am Image ermitteln, ob <code>-fa on --load-mode none</code> oder{' '}
              <code>-fa 1 --no-mmap</code> unterstützt wird. Auf Strix Halo ist eines von beiden
              zwingend. Kennt der Build <code>--lazy-mode on-direct</code> (strix-llama), kommt
              das dazu.
            </span>
          )}
        </div>
      </form>
    </Modal>
  )
}
