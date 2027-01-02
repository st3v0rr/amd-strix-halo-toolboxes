import { useId, useState } from 'react'
import { useQuery } from '@tanstack/react-query'

import {
  CONTAINER_PORT,
  EXTRA_ARGS_LAZY_DIRECT,
  EXTRA_ARGS_NEW,
  EXTRA_ARGS_OLD,
  RPC_PORT,
} from '../../../../shared/constants.js'
import { get } from '../../api/client.js'
import { ImageSelect } from '../../components/ImageSelect.jsx'
import { EngineSwitch, LoomPackagePicker } from '../../components/LoomPackage.jsx'
import { ModelPicker } from '../../components/ModelPicker.jsx'
import { ProjectorPicker } from '../../components/ProjectorPicker.jsx'
import { SpeculativePicker } from '../../components/SpeculativePicker.jsx'
import { ContextPicker, VramEstimate } from '../../components/VramEstimate.jsx'
import { CopyButton, FieldError } from '../../components/ui.jsx'
import { plural } from '../../components/format.js'
import { rpcPeersOf, suggestName, switchEngine } from './serverForm.js'
import { inputValue } from './useStartServer.js'

/**
 * The fields of a llama-server or Loom server, the same in the start dialog
 * and the profile dialog: engine, model, image, ports, llama-server options,
 * RPC nodes, API key and extra arguments.
 *
 * @param {object} props
 * @param {object} props.form see serverForm.js
 * @param {(patch: object) => void} props.onChange merges a patch into the form
 * @param {Record<string, string>} props.errors from serverFormErrors
 * @param {string} [props.nameHint] what the name is used for besides
 * @param {string} [props.apiKeyPlaceholder]
 */
export function ServerFields({
  form,
  onChange,
  errors,
  nameHint,
  apiKeyPlaceholder = 'Leave empty for a random key',
}) {
  const id = useId()
  const settings = useQuery({
    queryKey: ['settings'],
    queryFn: () => get('/settings'),
  })
  // Only used to check the estimate against the machine's real GTT budget;
  // absent (on a development machine without amdgpu) it hides the comparison.
  const system = useQuery({
    queryKey: ['system'],
    queryFn: () => get('/system'),
    retry: false,
    staleTime: 60_000,
  })
  const gttTotal = system.data?.gpu?.gttTotal ?? null
  const allowCustom = settings.data?.settings?.allowCustomImages
  const isLoom = form.engine === 'loom'
  const set = (key) => (e) => onChange({ [key]: inputValue(e) })
  const { peers } = rpcPeersOf(form)

  const pickModel = (patch) =>
    onChange({
      ...patch,
      ...(patch.modelPath ? { name: suggestName(form, patch.modelPath) } : null),
    })

  return (
    <>
      <EngineSwitch
        value={form.engine}
        onChange={(engine) => onChange(switchEngine(form, engine, settings.data?.settings?.defaultImage))}
      />

      <div className="field" role="group" aria-labelledby={`${id}-model`}>
        <span id={`${id}-model`} className="field-label">
          {isLoom ? 'Loom package' : 'Model'}
        </span>
        {isLoom ? (
          <LoomPackagePicker value={form.modelPath} preset={form.loomPreset} onChange={pickModel} />
        ) : (
          <>
            <ModelPicker value={form.modelPath} onChange={(modelPath) => pickModel({ modelPath })} />
            {form.modelPath ? <p className="small mono faint">{form.modelPath}</p> : null}
          </>
        )}
      </div>

      {isLoom ? null : (
        <>
          <ProjectorPicker
            modelPath={form.modelPath}
            value={form.mmprojPath}
            onChange={(mmprojPath) => onChange({ mmprojPath })}
          />
          <SpeculativePicker
            specType={form.specType}
            specDraftModel={form.specDraftModel}
            specDraftNMax={form.specDraftNMax}
            onChange={onChange}
          />
          <VramEstimate
            modelPath={form.modelPath}
            gttTotal={gttTotal}
            onPick={(ctxSize) => onChange({ ctxSize })}
          />
        </>
      )}

      <div className="form-grid">
        <div className="field">
          <label htmlFor={`${id}-name`}>Name</label>
          <input
            id={`${id}-name`}
            type="text"
            required
            value={form.name}
            aria-invalid={Boolean(errors.name)}
            onChange={(e) => onChange({ name: e.target.value, nameTouched: true })}
          />
          <FieldError>{errors.name}</FieldError>
          {!errors.name && (nameHint || isLoom) ? (
            <span className="hint">
              {nameHint}
              {nameHint && isLoom ? ' ' : ''}
              {isLoom ? 'Also the model name requests use; other names are accepted too.' : ''}
            </span>
          ) : null}
        </div>
        <div className="field">
          <label htmlFor={`${id}-port`}>Host port</label>
          <input
            id={`${id}-port`}
            type="number"
            required
            value={form.port}
            aria-invalid={Boolean(errors.port)}
            onChange={set('port')}
          />
          {errors.port ? (
            <FieldError>{errors.port}</FieldError>
          ) : (
            <span className="hint">Always {CONTAINER_PORT} inside the container.</span>
          )}
        </div>
      </div>
      {isLoom ? (
        <p className="hint">
          Loom has no <code>stop</code>, no JSON schema output, no logprobs and no <code>/v1/messages</code>.
          Clients that need them stay on llama.cpp.
        </p>
      ) : null}

      <div className="field">
        <label htmlFor={`${id}-image`}>Image</label>
        {allowCustom ? (
          <input id={`${id}-image`} type="text" value={form.image} onChange={set('image')} />
        ) : (
          <ImageSelect id={`${id}-image`} kind={form.engine} value={form.image} onChange={set('image')} />
        )}
      </div>

      {isLoom ? null : (
        <>
          <div className="form-grid">
            <ContextPicker
              modelPath={form.modelPath}
              value={form.ctxSize}
              gttTotal={gttTotal}
              onChange={(ctxSize) => onChange({ ctxSize })}
            />
            <div className="field">
              <label htmlFor={`${id}-gpu-layers`}>GPU layers</label>
              <input
                id={`${id}-gpu-layers`}
                type="number"
                value={form.gpuLayers}
                aria-invalid={Boolean(errors.gpuLayers)}
                onChange={set('gpuLayers')}
              />
              <FieldError>{errors.gpuLayers}</FieldError>
            </div>
            <div className="field">
              <label htmlFor={`${id}-threads`}>Threads</label>
              <input
                id={`${id}-threads`}
                type="number"
                value={form.threads}
                aria-invalid={Boolean(errors.threads)}
                onChange={set('threads')}
              />
              <FieldError>{errors.threads}</FieldError>
            </div>
          </div>

          <div className="field">
            <label htmlFor={`${id}-rpc-peers`}>RPC nodes (optional)</label>
            <textarea
              id={`${id}-rpc-peers`}
              rows={3}
              placeholder={'192.168.100.11\n192.168.100.12'}
              value={form.rpcPeerText}
              aria-invalid={Boolean(errors.rpcPeers)}
              onChange={set('rpcPeerText')}
            />
            <span className="hint">
              One address per line; without a port, {RPC_PORT} is assumed. Each of these machines needs a
              running RPC worker first — the nodes are checked before the start. All nodes must run the same
              image build as this server.
            </span>
            <FieldError>{errors.rpcPeers}</FieldError>
            {peers.length ? (
              <span className="hint">
                {plural(peers.length, 'node')}: <code>{peers.join(', ')}</code>
              </span>
            ) : null}
          </div>
        </>
      )}

      <ApiKeyInput
        id={`${id}-api-key`}
        value={form.apiKey}
        placeholder={apiKeyPlaceholder}
        onChange={(apiKey) => onChange({ apiKey })}
      />

      <div className="field">
        <label htmlFor={`${id}-extra-args`}>
          {isLoom ? 'Extra loom-serve arguments' : 'Extra llama-server arguments'}
        </label>
        <input
          id={`${id}-extra-args`}
          type="text"
          placeholder={isLoom ? 'Usually empty' : 'Leave empty to detect automatically'}
          value={form.extraArgs}
          onChange={set('extraArgs')}
        />
        {isLoom ? null : (
          <span className="hint">
            Empty: the image is checked for whether it supports <code>{EXTRA_ARGS_NEW}</code> or{' '}
            <code>{EXTRA_ARGS_OLD}</code>; one of them is required on Strix Halo. If the build knows{' '}
            <code>{EXTRA_ARGS_LAZY_DIRECT}</code> (strix-llama), that is added.
          </span>
        )}
      </div>
    </>
  )
}

/** An editable API key: hidden while typed, with Show/Hide and Copy. */
function ApiKeyInput({ id, value, placeholder, onChange }) {
  const [shown, setShown] = useState(false)
  return (
    <div className="field">
      <label htmlFor={id}>API key</label>
      <div className="row">
        <input
          id={id}
          className="grow mono"
          type={shown ? 'text' : 'password'}
          autoComplete="new-password"
          spellCheck={false}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <button type="button" className="btn btn-sm" onClick={() => setShown((v) => !v)} disabled={!value}>
          {shown ? 'Hide' : 'Show'}
        </button>
        <CopyButton value={value} />
      </div>
    </div>
  )
}
