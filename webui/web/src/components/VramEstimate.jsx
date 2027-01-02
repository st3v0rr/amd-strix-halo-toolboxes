import { useQuery } from '@tanstack/react-query'

import { get, qs } from '../api/client.js'
import { estimateAt } from '../../../shared/vram.js'
import { formatBytes, formatNumber } from './format.js'

// Up to 1M: current models (Qwen and others) ship 1M windows, often through
// YaRN on a 256k training context, so the GGUF's context_length alone would
// stop the table and the slider short of what the model is used with.
const CONTEXTS = [16384, 32768, 65536, 131072, 262144, 524288, 1048576]

/** The slider moves in these steps; the number field takes anything. */
const STEP = 16384

/**
 * The measured estimate for a model, shared by the table and the picker.
 *
 * Both call this with the same key, so react-query issues one request and
 * hands the result to both.
 */
function useEstimate(modelPath) {
  return useQuery({
    queryKey: ['estimate', modelPath],
    queryFn: () => get(`/models/estimate${qs({ path: modelPath, contexts: CONTEXTS.join(',') })}`),
    enabled: Boolean(modelPath),
    retry: false,
    staleTime: 10 * 60_000,
  })
}

/**
 * VRAM estimate for the selected model, with each context size checked against
 * the live GTT budget.
 *
 * GTT is the number that matters on Strix Halo: it is the slice of unified
 * memory the iGPU may use (the `amdgpu.gttsize` boot parameter), and exceeding
 * it is what turns a model load into a crash.
 */
export function VramEstimate({ modelPath, gttTotal, onPick }) {
  const estimate = useEstimate(modelPath)

  if (!modelPath) return null
  if (estimate.isLoading) return <p className="small muted">Estimating VRAM…</p>
  if (estimate.isError) {
    return <p className="small faint">No VRAM estimate: {estimate.error.message}</p>
  }

  const data = estimate.data
  if (!data?.rows?.length) return null

  return (
    <div className="stack-sm">
      <div className="row-between">
        <h3>VRAM estimate</h3>
        <span className="small faint">
          Model {formatBytes(data.modelSizeBytes)}
          {data.maxContext ? ` · trained for ${formatNumber(data.maxContext)} tokens` : ''}
        </span>
      </div>

      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th className="num">Context size</th>
              <th className="num">KV cache</th>
              <th className="num">Total</th>
              <th className="actions" aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => {
              const overBudget = gttTotal ? row.totalBytes > gttTotal : false
              const overTrained = data.maxContext ? row.ctxSize > data.maxContext : false
              return (
                <tr key={row.ctxSize}>
                  <td className="num">{formatNumber(row.ctxSize)}</td>
                  <td className="num">{formatBytes(row.kvBytes)}</td>
                  <td className="num">{formatBytes(row.totalBytes)}</td>
                  <td className="actions">
                    <div className="row-end">
                      {overBudget ? (
                        <span className="badge badge-danger">Over the GTT budget</span>
                      ) : (
                        <>
                          {/* Past the training context is a warning, not a stop:
                            YaRN-extended models run there by design. */}
                          {overTrained ? (
                            <span className="badge badge-warn">Past the training context</span>
                          ) : null}
                          <button type="button" className="btn btn-sm" onClick={() => onPick?.(row.ctxSize)}>
                            Use
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {data.warning ? <p className="small faint">{data.warning}</p> : null}
      {gttTotal ? <p className="small faint">GTT budget of this machine: {formatBytes(gttTotal)}.</p> : null}
    </div>
  )
}

/**
 * Pick a context size, with the cost of the choice shown next to it.
 *
 * A slider alone would be wrong: llama.cpp takes any number, and useful values
 * like 90 000 do not sit on a 16k grid. So the slider is the coarse control and
 * the number field stays authoritative — and the figure beside them follows
 * both, which the table above, at fixed sizes, cannot do.
 *
 * @param {object} props
 * @param {string} props.modelPath selected model, for the estimate
 * @param {number} props.value current context size
 * @param {number|null} props.gttTotal the machine's GTT budget, if known
 * @param {(ctxSize: number) => void} props.onChange
 */
export function ContextPicker({ modelPath, value, gttTotal, onChange }) {
  const estimate = useEstimate(modelPath)
  const rows = estimate.data?.rows
  const maxContext = estimate.data?.maxContext

  // The slider reaches the largest estimated context (1M) or the training
  // context, whichever is more: a 256k-trained model may run at 1M with YaRN,
  // and the hint below still flags any value past the training context. The
  // number field takes anything up to the server's 4M limit.
  const sliderMax = Math.max(STEP, maxContext ?? 0, CONTEXTS[CONTEXTS.length - 1])
  const at = estimateAt(rows, value)
  const overBudget = at && gttTotal ? at.totalBytes > gttTotal : false
  const overTrained = maxContext ? value > maxContext : false

  return (
    <div className="field">
      <label htmlFor="ctxSize">Context size</label>
      <input
        id="ctxSize"
        type="number"
        min={256}
        max={4_000_000}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <input
        type="range"
        aria-label="Context size, coarse"
        min={STEP}
        max={sliderMax}
        step={STEP}
        value={Math.min(Math.max(value, STEP), sliderMax)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      <span className="hint">
        {at ? (
          <>
            ≈ {formatBytes(at.totalBytes)} in total, of which {formatBytes(at.kvBytes)} KV cache.
            {overBudget ? <strong className="text-danger"> Over the GTT budget.</strong> : null}
            {overTrained ? <> Past the training context of {formatNumber(maxContext)}.</> : null}
          </>
        ) : (
          <>The slider moves in steps of {formatNumber(STEP)}; the field takes any value.</>
        )}
      </span>
    </div>
  )
}
