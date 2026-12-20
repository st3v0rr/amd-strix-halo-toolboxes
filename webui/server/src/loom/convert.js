import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { CONTAINER_MODELS_DIR, IMAGE_REPO } from '../../../shared/constants.js'
import { AppError, badRequest, conflict, failedDependency } from '../lib/errors.js'
import { run, stream } from '../lib/exec.js'
import { safeResolve } from '../models/paths.js'
import { diskUsage, invalidateModelCache } from '../models/scan.js'
import { imageId } from '../podman/client.js'
import { kindOfRef } from '../images/catalog.js'
import { checkLoomRepo, loomPackageInfo } from './catalog.js'
import {
  LOOM_PACKAGES_DIR,
  checkPackageName,
  gib,
  installWithLoomFetch,
  loomImage,
  plan,
  planOrigins,
  prefetchOrigins,
  runningFetch,
  sizeOfIn,
  writeTokenFile,
} from './fetch.js'
import { NeedMoreBytes, TYPE_NAME, parseLayout, readLayout, shardPaths } from './gguf-layout.js'

/**
 * Making a Loom package from a GGUF of one's own — a fine-tune, an
 * abliterated or uncensored variant — with a published package as template.
 *
 * A package's Loom programs are generated for the exact tensor types of its
 * GGUF, but find the tensors by name. So the source's tensors are written in
 * the template's layout, under the template's own GGUF header, and the
 * template's programs run them. Two cases:
 *
 *  - same layout (every tensor the same name, shape and type, as for
 *    Huihui's abliterated Qwen3.8-Flash-Next against unsloth's UD-Q4_K_XL):
 *    the bytes are copied as they are, lossless;
 *  - other types, same names and shapes: the source is requantized to the
 *    template's types first (llama-quantize with an importance matrix from
 *    llama-imatrix). A precise source (Q8_0, BF16) is needed for that to be
 *    worth anything.
 *
 * Only the template's headers are fetched (Range requests, a few megabytes),
 * never its weights. The result is checked with llama-perplexity's KL
 * divergence against the source before loom-fetch installs the package with
 * the written files as its origin and the card's checksums waived.
 */

const RAW = 'https://huggingface.co'
const WIKITEXT = 'https://huggingface.co/datasets/ggml-org/ci/resolve/main/wikitext-2-raw-v1.zip'
/** Same layout copies bytes, so the logits must match; anything above this means a mix-up. */
const KLD_COPY_MAX = 0.01
/** A requantized model above this is broken, not just lossy (Q4_K_M lands near 0.1). */
const KLD_REQUANT_MAX = 0.5
const CHUNK = 64 << 20

/** Fetch the header of a remote GGUF: grow the Range until it parses. */
async function fetchHeader(url, token) {
  let size = 16 << 20
  for (;;) {
    const res = await fetch(url, {
      headers: { Range: `bytes=0-${size - 1}`, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      redirect: 'follow',
    })
    if (!res.ok) throw new AppError(502, 'hf_error', `Header von ${url} nicht lesbar: HTTP ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    try {
      return { layout: parseLayout(buf), header: buf }
    } catch (err) {
      if (!(err instanceof NeedMoreBytes) || buf.length < size || size >= 512 << 20) throw err
      size = Math.max(size * 2, err.atLeast)
    }
  }
}

/** A GGUF file's set: a split model's shards share one, any other file is its own. */
const setKey = (p) => p.replace(/-\d{5}-of-\d{5}\.gguf$/, '.gguf')

/**
 * The model weights among a plan's origins: the largest set of GGUF files
 * (one file, or a split model's shards) and the origin holding it. The rest of
 * that origin — a projector, an MTP head — is carried along, not converted.
 */
export function mainOrigin(origins) {
  let best = null
  for (const origin of origins) {
    const sets = new Map()
    for (const f of origin.files) {
      if (!/\.gguf$/.test(f.path)) continue
      const key = setKey(f.path)
      const set = sets.get(key) ?? { bytes: 0, files: [] }
      set.bytes += f.size
      set.files.push(f)
      sets.set(key, set)
    }
    for (const set of sets.values()) {
      if (!best || set.bytes > best.bytes) {
        best = { ...origin, bytes: set.bytes, model: set.files.sort((a, b) => a.path.localeCompare(b.path)) }
      }
    }
  }
  if (!best) return null
  const inModel = new Set(best.model.map((f) => f.path))
  return { ...best, extra: best.files.filter((f) => !inModel.has(f.path)) }
}

/**
 * Compare the template's tensors with the source's. Pure, for testing.
 *
 * @param {{tensors: {name: string, dims: number[], type: number, size: number}[]}[]} refLayouts
 * @param {Map<string, {dims: number[], type: number, size: number}>} source
 */
export function compareLayouts(refLayouts, source) {
  const missing = []
  const shape = []
  const types = new Map()
  let refBytes = 0
  let srcBytes = 0
  let elements = 0
  for (const layout of refLayouts) {
    for (const t of layout.tensors) {
      const s = source.get(t.name)
      if (!s) {
        missing.push(t.name)
        continue
      }
      if (s.dims.join('x') !== t.dims.join('x')) {
        shape.push(`${t.name}: ${s.dims.join('×')} statt ${t.dims.join('×')}`)
        continue
      }
      if (s.type !== t.type) {
        const key = `${TYPE_NAME[s.type]}→${TYPE_NAME[t.type]}`
        types.set(key, (types.get(key) ?? 0) + 1)
      }
      refBytes += t.size
      srcBytes += s.size
      elements += t.dims.reduce((a, b) => a * b, 1)
    }
  }
  const mismatched = [...types.values()].reduce((a, b) => a + b, 0)
  const mode = missing.length || shape.length ? 'incompatible' : mismatched === 0 ? 'copy' : 'requantize'
  return {
    mode,
    missing,
    shape,
    typeChanges: Object.fromEntries(types),
    mismatched,
    sourceBits: elements ? (srcBytes * 8) / elements : null,
    targetBits: elements ? (refBytes * 8) / elements : null,
  }
}

/** Every tensor of a (split) source GGUF, by name, with where its bytes are. */
async function sourceTensors(firstAbs) {
  const map = new Map()
  const files = shardPaths(firstAbs)
  for (const file of files) {
    if (!fs.existsSync(file)) throw badRequest(`Teil der Quelle fehlt: ${path.basename(file)}.`)
    const layout = await readLayout(file)
    for (const t of layout.tensors) map.set(t.name, { ...t, file, at: layout.dataStart + t.offset })
  }
  return { map, files }
}

/**
 * Everything decided before work starts: whether the source fits the
 * template, how (copy or requantize), what that costs and what to warn about.
 * Cheap — the template's headers and the source's are read, nothing else.
 *
 * @param {object} ctx
 * @param {{repo: string, preset?: string, source: string}} req
 */
export async function analyzeConversion(ctx, { repo, preset = '', source }) {
  checkLoomRepo(repo)
  const token = ctx.config.data.hfToken || ''
  const modelsDir = ctx.settings.modelsDir
  const info = await loomPackageInfo(token, repo)
  if (!info.text) throw badRequest(`${repo} ist kein Textmodell; ein Loom-Server hier bedient nur Textmodelle.`)
  if (preset && !info.presets.some((p) => p.name === preset)) {
    throw badRequest(`Das Paket hat kein Preset '${preset}'. Vorhanden: ${info.presets.map((p) => p.name).join(', ')}.`)
  }
  if (!preset && info.presets.length > 1) {
    throw badRequest(`Das Paket hat mehrere Presets (${info.presets.map((p) => p.name).join(', ')}). Bitte eines wählen.`)
  }
  if (!preset && info.presets.length === 1) preset = info.presets[0].name
  const image = loomImage()
  if (!(await imageId(image))) throw failedDependency(`Das Image ${image} liegt nicht lokal vor. Lade es zuerst unter „Images“.`)

  const sourceAbs = safeResolve(modelsDir, source)
  if (!/\.gguf$/.test(sourceAbs) || !fs.existsSync(sourceAbs)) throw badRequest(`Keine GGUF-Datei unter ${source}.`)
  const { map, files: sourceFiles } = await sourceTensors(sourceAbs)

  const planned = await plan(image, repo, preset, null)
  const origins = planOrigins(planned.files ?? [], repo, '.', () => null)
  const main = mainOrigin(origins)
  if (!main) throw new AppError(502, 'loom_plan_failed', 'Das Paket nennt keine GGUF-Gewichte.')
  const refs = []
  for (const f of main.model) {
    const url = `${RAW}/${main.repo}/resolve/${main.revision}/${f.path.split('/').map(encodeURIComponent).join('/')}`
    const { layout, header } = await fetchHeader(url, token)
    refs.push({ path: f.path, size: f.size, layout, header: header.subarray(0, layout.dataStart) })
  }
  const cmp = compareLayouts(refs.map((r) => r.layout), map)
  const warnings = []
  if (cmp.mode === 'requantize' && cmp.sourceBits && cmp.targetBits && cmp.sourceBits < cmp.targetBits + 1.5) {
    warnings.push(
      `Die Quelle hat nur ${cmp.sourceBits.toFixed(1)} Bit pro Gewicht, das Ziel ${cmp.targetBits.toFixed(1)}: Neu quantisieren aus einer so ungenauen Quelle kostet spürbar Qualität. Besser eine Q8_0- oder BF16-Fassung nehmen.`,
    )
  }
  const sourceBytes = sourceFiles.reduce((s, f) => s + fs.statSync(f).size, 0)
  return {
    repo,
    preset,
    source: path.relative(modelsDir, sourceAbs).split(path.sep).join('/'),
    sourceFiles: sourceFiles.length,
    sourceBytes,
    template: { repo: main.repo, revision: main.revision, origin: main.origin, files: main.model.length, bytes: main.bytes, extra: main.extra.map((f) => f.path) },
    ...cmp,
    missing: cmp.missing.slice(0, 20),
    missingCount: cmp.missing.length,
    shape: cmp.shape.slice(0, 20),
    warnings,
    // internal, not sent to the client
    _internal: { refs, map, planned, main, image, sourceAbs },
  }
}

/** Free memory as the kernel counts it, for the GPU steps on unified memory. */
function memAvailable() {
  try {
    const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync('/proc/meminfo', 'utf8'))
    return m ? Number(m[1]) * 1024 : null
  } catch {
    return null
  }
}

/** A llama.cpp image to run llama-imatrix, llama-quantize and llama-perplexity from. */
async function llamaImage(ctx) {
  for (const ref of [ctx.settings.defaultImage, `${IMAGE_REPO}:vulkan-radv`]) {
    if (ref && kindOfRef(ref) === 'llama' && (await imageId(ref))) return ref
  }
  throw failedDependency(`Kein llama.cpp-Image liegt lokal vor (z. B. ${IMAGE_REPO}:vulkan-radv). Lade eines unter „Images“.`)
}

/** `podman run` of a llama.cpp tool with the tree mounted and, for GPU work, the GPU. */
function toolArgv(image, modelsDir, tool, args, { gpu = true } = {}) {
  const argv = ['run', '--rm', '--cap-drop=all', '--security-opt=no-new-privileges']
  if (gpu) argv.push('--device', '/dev/dri', '--device', '/dev/kfd', '--group-add', 'video', '--group-add', 'render', '--security-opt', 'seccomp=unconfined')
  argv.push('-v', `${modelsDir}:${CONTAINER_MODELS_DIR}:z`, '--entrypoint', tool, image, ...args)
  return argv
}

/** Run a tool, logging its output lines; resolves with the collected output. */
function runTool(jobCtx, argv, { filter = () => true } = {}) {
  const lines = []
  return new Promise((resolve, reject) => {
    const child = stream('podman', argv, {
      onStdout: (l) => (lines.push(l), filter(l) && jobCtx.appendLog(l)),
      onStderr: (l) => (lines.push(l), filter(l) && jobCtx.appendLog(l)),
      onExit: (code) => (code === 0 ? resolve(lines.join('\n')) : reject(new AppError(502, 'tool_failed', `${argv[argv.indexOf('--entrypoint') + 1]} endete mit Code ${code}. Details stehen im Job-Log.`))),
    })
    child.on('error', reject)
    jobCtx.onCancel(() => child.kill('SIGTERM'))
  })
}

/** llama-perplexity's KL-divergence summary. */
export function parseKld(output) {
  const num = (re) => {
    const m = re.exec(output)
    return m ? Number(m[1]) : null
  }
  return {
    kld: num(/Mean\s+KLD:\s+([\d.]+)/),
    sameTop: num(/Same top p:\s+([\d.]+)/),
    pplRatio: num(/Mean PPL\(Q\)\/PPL\(base\)\s*:\s+([\d.]+)/),
  }
}

/** The llama-quantize type list for the template's tensors: anchored, exact names. */
export function tensorTypeFile(refLayouts) {
  const lines = []
  for (const layout of refLayouts) {
    for (const t of layout.tensors) {
      if (t.dims.length >= 2) lines.push(`^${t.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$=${TYPE_NAME[t.type]}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * Write each template shard: its header byte for byte, then every tensor's
 * bytes from the source map at the template's offset. Padding stays zero
 * (the file is created at its full size first).
 */
export async function graft(refs, sourceMap, outDir, onProgress = () => {}) {
  const total = refs.reduce((s, r) => s + r.layout.tensors.reduce((a, t) => a + t.size, 0), 0)
  let done = 0
  const handles = new Map()
  const handleFor = async (file) => {
    if (!handles.has(file)) handles.set(file, await fsp.open(file, 'r'))
    return handles.get(file)
  }
  const buf = Buffer.alloc(CHUNK)
  try {
    for (const ref of refs) {
      const out = path.join(outDir, ref.path)
      await fsp.mkdir(path.dirname(out), { recursive: true })
      const fh = await fsp.open(out, 'w')
      try {
        await fh.truncate(ref.size)
        await fh.write(ref.header, 0, ref.header.length, 0)
        for (const t of ref.layout.tensors) {
          const src = sourceMap.get(t.name)
          if (!src || src.size !== t.size || src.type !== t.type) throw new Error(`Tensor ${t.name} passt nicht`)
          const inp = await handleFor(src.file)
          let left = t.size
          let from = src.at
          let to = ref.layout.dataStart + t.offset
          while (left > 0) {
            const n = Math.min(left, CHUNK)
            const { bytesRead } = await inp.read(buf, 0, n, from)
            if (bytesRead !== n) throw new Error(`Quelle zu kurz bei ${t.name}`)
            await fh.write(buf, 0, n, to)
            left -= n
            from += n
            to += n
            done += n
          }
          onProgress(done, total)
        }
      } finally {
        await fh.close()
      }
    }
  } finally {
    for (const h of handles.values()) await h.close()
  }
}

/**
 * Start the conversion as a job, after the analysis said it can work.
 *
 * @param {object} ctx
 * @param {{repo: string, preset?: string, source: string, name: string, verify?: boolean}} req
 */
export async function startLoomConvert(ctx, req) {
  const name = checkPackageName(req.name)
  const output = `${LOOM_PACKAGES_DIR}/${name}`
  const modelsDir = ctx.settings.modelsDir
  const outputAbs = safeResolve(modelsDir, output)
  if (fs.existsSync(outputAbs)) throw conflict(`Unter ${output} liegt schon etwas. Wähle einen anderen Namen oder lösche es zuerst.`)
  if (runningFetch(ctx, output) || ctx.jobs.list({ type: 'loom-convert' }).some((j) => !j.finished && j.meta?.output === output)) {
    throw conflict(`${output} wird bereits erstellt.`)
  }
  const analysis = await analyzeConversion(ctx, req)
  if (analysis.mode === 'incompatible') {
    throw badRequest(
      `Die Quelle passt nicht zur Vorlage: ${analysis.missingCount ? `${analysis.missingCount} Tensoren fehlen (z. B. ${analysis.missing.slice(0, 3).join(', ')})` : analysis.shape.slice(0, 2).join('; ')}.`,
    )
  }
  const verify = req.verify !== false
  const needsGpu = verify || analysis.mode === 'requantize'
  const llama = needsGpu || analysis.mode === 'requantize' ? await llamaImage(ctx) : null
  // Written shards, plus a requantized copy; the package then hard-links them.
  const scratchBytes = analysis.template.bytes * (analysis.mode === 'requantize' ? 2 : 1)
  const disk = await diskUsage(modelsDir)
  if (disk.freeBytes != null && scratchBytes > disk.freeBytes) {
    throw failedDependency(`Zu wenig Platz: benötigt werden etwa ${gib(scratchBytes)}, frei sind ${gib(disk.freeBytes)}.`)
  }
  if (needsGpu) {
    const avail = memAvailable()
    if (avail !== null && avail < analysis.sourceBytes * 1.05) {
      throw failedDependency(
        `Für ${analysis.mode === 'requantize' ? 'die Importance-Matrix' : 'die Qualitätsprüfung'} muss das Modell (${gib(analysis.sourceBytes)}) in den Speicher passen, frei sind ${gib(avail)}. Stoppe laufende Server${analysis.mode === 'copy' ? ' oder verzichte auf die Prüfung' : ''}.`,
      )
    }
  }
  const jobKey = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const scratch = `.loom-fetch/${jobKey}`
  const { _internal, ...meta } = analysis
  return ctx.jobs.start(
    {
      type: 'loom-convert',
      lane: 'loom-convert',
      title: `${analysis.source} → ${output} (${analysis.mode === 'copy' ? 'gleiches Layout, verlustfrei' : 'neu quantisiert'})`,
      meta: { ...meta, output, verify },
    },
    (jobCtx) => runConvert(ctx, jobCtx, { ...req, analysis, internal: _internal, output, outputAbs, scratch, jobKey, verify, llama }),
  )
}

async function runConvert(ctx, jobCtx, p) {
  const { appendLog, setMessage, setProgress, signal } = jobCtx
  const modelsDir = ctx.settings.modelsDir
  const scratchAbs = safeResolve(modelsDir, p.scratch)
  const inTree = (abs) => `${CONTAINER_MODELS_DIR}/${path.relative(modelsDir, abs).split(path.sep).join('/')}`
  const { refs, planned, main, image } = p.internal
  let sourceMap = p.internal.map
  const tokenFile = writeTokenFile(ctx, p.jobKey)
  let ok = false
  try {
    fs.mkdirSync(scratchAbs, { recursive: true })
    let texts = null
    const wikitext = async () => {
      if (texts) return texts
      setMessage('lädt Wikitext für Kalibrierung und Prüfung …')
      const zip = path.join(scratchAbs, 'wikitext.zip')
      const res = await fetch(WIKITEXT, { redirect: 'follow' })
      if (!res.ok) throw new AppError(502, 'hf_error', `Wikitext nicht ladbar: HTTP ${res.status}`)
      fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()))
      await run('python3', ['-I', '-c', 'import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nfor n in z.namelist():\n    if n.endswith(("wiki.train.raw", "wiki.test.raw")):\n        open(sys.argv[2] + "/" + n.rsplit("/", 1)[-1], "wb").write(z.read(n))', zip, scratchAbs], { timeoutMs: 60_000 })
      texts = { train: path.join(scratchAbs, 'wiki.train.raw'), test: path.join(scratchAbs, 'wiki.test.raw') }
      return texts
    }

    if (p.analysis.mode === 'requantize') {
      const t = await wikitext()
      setMessage('llama-imatrix berechnet die Importance-Matrix …')
      const imatrix = path.join(scratchAbs, 'imatrix.gguf')
      await runTool(jobCtx, toolArgv(p.llama, modelsDir, 'llama-imatrix', ['-m', inTree(p.internal.sourceAbs), '-f', inTree(t.train), '-c', '512', '--chunks', '100', '-ngl', '999', '-fa', 'on', '-o', inTree(imatrix)]), { filter: (l) => /chunk|Final|error/i.test(l) })
      if (signal.aborted) return { cancelled: true }
      const typesFile = path.join(scratchAbs, 'tensor-types.txt')
      fs.writeFileSync(typesFile, tensorTypeFile(refs.map((r) => r.layout)))
      const raw = path.join(scratchAbs, 'requantized.gguf')
      setMessage('llama-quantize quantisiert ins Layout der Vorlage …')
      await runTool(jobCtx, toolArgv(p.llama, modelsDir, 'llama-quantize', ['--allow-requantize', '--imatrix', inTree(imatrix), '--tensor-type-file', inTree(typesFile), inTree(p.internal.sourceAbs), inTree(raw), 'Q4_K_M'], { gpu: false }), { filter: (l) => /size|error|time/i.test(l) })
      if (signal.aborted) return { cancelled: true }
      sourceMap = new Map()
      const layout = await readLayout(raw)
      for (const t of layout.tensors) sourceMap.set(t.name, { ...t, file: raw, at: layout.dataStart + t.offset })
    }

    setMessage('schreibt die Gewichte im Layout der Vorlage …')
    const graftDir = path.join(scratchAbs, 'graft')
    let lastPct = -1
    await graft(refs, sourceMap, graftDir, (done, total) => {
      const pct = Math.floor((done / total) * 100)
      if (pct !== lastPct) setProgress({ pct, done, total, rate: null, eta: null })
      lastPct = pct
    })
    appendLog(`${refs.length} Datei(en) im Layout von ${main.repo} geschrieben.`)
    if (signal.aborted) return { cancelled: true }

    // The rest of that origin (projector, MTP head) has to be in the same
    // directory: hard-linked from the tree when it is there, else downloaded.
    const missingExtra = []
    const [owner, repoName] = main.repo.split('/')
    for (const f of main.extra) {
      const target = path.join(graftDir, f.path)
      const found = [repoName, `${owner}__${repoName}`]
        .map((d) => path.join(modelsDir, d, f.path))
        .find((c) => fs.existsSync(c) && fs.statSync(c).size === f.size)
      if (found) {
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.linkSync(found, target)
        appendLog(`${f.path}: aus dem Modellbaum übernommen.`)
      } else {
        missingExtra.push(f)
      }
    }
    if (missingExtra.length) {
      const extraOrigin = { origin: main.origin, repo: main.repo, revision: main.revision, dir: path.relative(modelsDir, graftDir), missing: missingExtra }
      if (!(await prefetchOrigins(ctx, jobCtx, [extraOrigin]))) return { cancelled: true }
    }

    if (p.verify) {
      const t = await wikitext()
      setMessage('prüft die Qualität (KL-Divergenz gegen die Quelle) …')
      setProgress({ pct: null, done: null, total: null, rate: null, eta: null })
      const base = path.join(scratchAbs, 'base.kld')
      const common = ['-f', inTree(t.test), '-c', '512', '--chunks', '40', '-ngl', '999', '-fa', 'on']
      await runTool(jobCtx, toolArgv(p.llama, modelsDir, 'llama-perplexity', ['-m', inTree(p.internal.sourceAbs), ...common, '--kl-divergence-base', inTree(base)]), { filter: (l) => /Final|error/i.test(l) })
      if (signal.aborted) return { cancelled: true }
      const out = await runTool(jobCtx, toolArgv(p.llama, modelsDir, 'llama-perplexity', ['-m', inTree(path.join(graftDir, refs[0].path)), ...common, '--kl-divergence-base', inTree(base), '--kl-divergence']), { filter: (l) => /Mean|Same top|error/i.test(l) })
      const q = parseKld(out)
      const limit = p.analysis.mode === 'copy' ? KLD_COPY_MAX : KLD_REQUANT_MAX
      appendLog(`Qualität: KL-Divergenz ${q.kld}, gleiches Top-Token ${q.sameTop} %, Perplexität ×${q.pplRatio}`)
      if (q.kld === null || q.kld > limit) {
        throw new AppError(422, 'loom_convert_quality', `Die Prüfung schlug fehl: KL-Divergenz ${q.kld ?? 'unlesbar'} (erlaubt bis ${limit}). Das Ergebnis wird verworfen.`)
      }
      fs.rmSync(base, { force: true })
    }

    // Everything else the package needs (MTP head, projector) comes from its
    // own origins, as for a fetch; the model origin is the written files.
    const others = planOrigins((planned.files ?? []).filter((f) => !String(f.origin).startsWith(`@${main.origin}/`)), p.repo, p.scratch, sizeOfIn(modelsDir))
    if (!(await prefetchOrigins(ctx, jobCtx, others))) return { cancelled: true }
    const installed = await installWithLoomFetch(ctx, jobCtx, {
      image,
      repo: p.repo,
      preset: p.analysis.preset,
      output: p.output,
      origins: { ...Object.fromEntries(others.map((o) => [o.origin, o.dir])), [main.origin]: `${p.scratch}/graft` },
      scratch: p.scratch,
      jobKey: p.jobKey,
      tokenFile,
      noVerify: true,
    })
    if (!installed) return { cancelled: true }
    ok = true
    setProgress({ pct: 100, done: null, total: null, rate: null, eta: 0 })
    appendLog(`Fertig: ${p.output}.`)
    return { output: p.output }
  } finally {
    // The package holds hard links to the written files; the scratch copies go.
    fs.rmSync(scratchAbs, { recursive: true, force: true })
    if (tokenFile) fs.rmSync(tokenFile, { force: true })
    if (!ok) fs.rmSync(p.outputAbs, { recursive: true, force: true })
    invalidateModelCache()
  }
}
