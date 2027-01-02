import { useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'

import { get } from '../api/client.js'
import { SPEC_DRAFT_N_MAX_DEFAULT, SPEC_DRAFT_N_MAX_MTP, SPEC_TYPES } from '../../../shared/constants.js'
import { formatBytes } from './format.js'

const LABEL = {
  'draft-mtp': 'MTP — Multi Token Prediction',
  'draft-simple': 'Smaller model of the same family',
  'draft-eagle3': 'EAGLE-3',
  'draft-dflash': 'DFlash',
  'draft-dspark': 'DSpark',
}

const NOTE = {
  'draft-mtp':
    'Needs an MTP head that belongs to the model. Qwen4 carries it in the model file — ' +
    'then the draft model stays empty. For Qwen3.8-Flash-Next it is in the MTP/ folder ' +
    'of the model repository instead (recommended: the shared-Q8_0 variant).',
  'draft-simple': 'Any smaller model of the same family, usable as it is.',
  'draft-eagle3': 'Needs a checkpoint converted for EAGLE-3 for exactly this model.',
  'draft-dflash': 'Needs a checkpoint converted for DFlash for exactly this model.',
  'draft-dspark':
    'Needs a checkpoint converted for DSpark for exactly this model. ' +
    'Currently supports Qwen3 backbones only.',
}

/**
 * Speculative decoding: draft several tokens with a small model, verify them
 * with the real one in a single pass.
 *
 * The draft model is required, and that is deliberate. An earlier version
 * offered `--spec-type` on its own; llama-server accepts that and then drafts
 * nothing, because the heads for a model like Qwen3.8-Flash-Next live in a
 * separate file its auto-discovery never looks at. No error, no speed-up, and
 * nothing to explain it — so the strategy and its model travel together.
 *
 * The exception is MTP on a model with its own head (Qwen4): there the field
 * may stay empty, and the server checks the model's GGUF before it starts.
 *
 * @param {object} props
 * @param {string} props.specType '' for off, else a SPEC_TYPES value
 * @param {string} props.specDraftModel path of the draft model, relative to the models dir
 * @param {number|null} props.specDraftNMax draft tokens, null for llama.cpp's default
 * @param {(patch: object) => void} props.onChange
 */
export function SpeculativePicker({ specType, specDraftModel, specDraftNMax, onChange }) {
  const models = useQuery({
    queryKey: ['models'],
    queryFn: () => get('/models'),
  })

  // Any GGUF can be a draft model, including the ones the model list hides
  // behind a shard group — an MTP head is a single file, so the flat list of
  // every group's primary is the right set to choose from.
  const candidates = useMemo(() => {
    const groups = models.data?.groups ?? []
    return groups
      .filter((g) => g.complete && g.primary)
      .map((g) => ({ rel: g.primary, label: g.primary, size: g.totalBytes }))
  }, [models.data])

  const on = Boolean(specType)
  const draftSize = candidates.find((c) => c.rel === specDraftModel)?.size

  return (
    <div className="field">
      <label htmlFor="specType">Speculative decoding</label>
      <select
        id="specType"
        value={specType || ''}
        onChange={(e) => {
          const next = e.target.value
          // MTP starts at its own measured best depth; the other strategies
          // keep llama.cpp's default. A value the user typed is kept only
          // while the strategy stays the same.
          const preset = next === 'draft-mtp' ? SPEC_DRAFT_N_MAX_MTP : SPEC_DRAFT_N_MAX_DEFAULT
          onChange({
            specType: next,
            // Switching off clears the rest, so a stale draft model cannot
            // travel with a profile that no longer speculates.
            specDraftModel: next ? specDraftModel : '',
            specDraftNMax: next ? ((next === specType ? specDraftNMax : null) ?? preset) : null,
          })
        }}
      >
        <option value="">Off</option>
        {SPEC_TYPES.map((t) => (
          <option key={t} value={t}>
            {LABEL[t]} ({t})
          </option>
        ))}
      </select>
      <span className="hint">
        {on ? (
          NOTE[specType]
        ) : (
          <>
            Off, as llama.cpp defaults. Drafts tokens ahead and verifies them in one pass — faster as long as
            the drafts are mostly right.
          </>
        )}
      </span>

      {on ? (
        <div className="stack-sm mt-1">
          <div className="field">
            <label htmlFor="specDraftModel">Draft model</label>
            <select
              id="specDraftModel"
              value={specDraftModel || ''}
              onChange={(e) => onChange({ specDraftModel: e.target.value })}
            >
              <option value="">
                {specType === 'draft-mtp' ? '— built into the model (e.g. Qwen4) —' : '— choose one —'}
              </option>
              {candidates.map((c) => (
                <option key={c.rel} value={c.rel}>
                  {c.label}
                </option>
              ))}
            </select>
            <span className="hint">
              {specDraftModel ? (
                <>
                  Passed as <code>--spec-draft-model</code>
                  {draftSize ? <> ({formatBytes(draftSize)})</> : null}.
                </>
              ) : specType === 'draft-mtp' ? (
                <>
                  Empty: the MTP head comes from the model file. Before the start it is checked for one —
                  without it the start is refused rather than running without a speed-up.
                </>
              ) : (
                <>
                  Required. Without a draft model the server starts but drafts nothing — and does not say why.
                  So the start is refused.
                </>
              )}
            </span>
          </div>

          <div className="field">
            <label htmlFor="specDraftNMax">Draft tokens per step</label>
            <input
              id="specDraftNMax"
              type="number"
              min={1}
              max={64}
              value={
                specDraftNMax ?? (specType === 'draft-mtp' ? SPEC_DRAFT_N_MAX_MTP : SPEC_DRAFT_N_MAX_DEFAULT)
              }
              onChange={(e) => {
                const n = Number(e.target.value)
                onChange({
                  specDraftNMax: Number.isFinite(n) && n > 0 ? n : null,
                })
              }}
            />
            <span className="hint">
              <code>--spec-draft-n-max</code>, llama.cpp’s default is {SPEC_DRAFT_N_MAX_DEFAULT}
              {specType === 'draft-mtp' ? <>; for MTP, {SPEC_DRAFT_N_MAX_MTP} is usually fastest</> : null}.
              More draft tokens only pay off while most of them are accepted.
            </span>
          </div>
        </div>
      ) : null}
    </div>
  )
}
