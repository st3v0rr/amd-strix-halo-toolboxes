import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { checkLoomRepo, parseBaseModel, parseStrixPerformance } from '../src/loom/catalog.js'
import {
  checkPackageName,
  defaultPackageName,
  deleteLoomPackage,
  parseFetchLine,
  planOrigins,
} from '../src/loom/fetch.js'
import { scanModels, invalidateModelCache } from '../src/models/scan.js'
import { buildLoomFetchArgv, buildLoomPlanArgv } from '../src/podman/argv.js'

const GB = 2 ** 30
const file = (origin, repo, p, size) => ({ origin, size, transport: { kind: 'hf', repository: repo, revision: 'abc', path: p } })
const PKG = 'loom-fun/Qwen-Qwen4-35B-A3B-loom'
const PLAN = [
  { origin: 'program/llm.loom', size: null, transport: { kind: 'hf', repository: PKG, path: 'program/llm.loom' } },
  file('@checkpoint/Qwen4-35B-A3B-Q4_K_M.gguf', 'loom-fun/Qwen4-35B-A3B-GGUF', 'Qwen4-35B-A3B-Q4_K_M.gguf', 36 * GB),
  file('@checkpoint/mmproj-Qwen4-35B-A3B-BF16.gguf', 'loom-fun/Qwen4-35B-A3B-GGUF', 'mmproj-Qwen4-35B-A3B-BF16.gguf', 0.9 * GB),
  file('@model/mtp-Qwen4-35B-A3B-Q8_0.gguf', PKG, 'mtp-Qwen4-35B-A3B-Q8_0.gguf', 2 * GB),
  file('@model/tokenizer.json', PKG, 'tokenizer.json', 9_000_000),
]

test('origins: other repos go to their usual directory, the package repo to scratch, every origin file included', () => {
  const plan = planOrigins(PLAN, PKG, '.loom-fetch/j1', () => null)
  assert.deepEqual(
    plan.map((o) => [o.origin, o.dir, o.missing.length]),
    [
      ['checkpoint', 'Qwen4-35B-A3B-GGUF', 2],
      ['model', '.loom-fetch/j1/model', 2],
    ],
  )
})

test('origins: files already in the tree with the right size are reused, not downloaded', () => {
  const sizes = { 'Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-Q4_K_M.gguf': 36 * GB }
  const plan = planOrigins(PLAN, PKG, 's', (rel) => sizes[rel] ?? null)
  const cp = plan.find((o) => o.origin === 'checkpoint')
  assert.equal(cp.dir, 'Qwen4-35B-A3B-GGUF')
  assert.deepEqual(cp.missing.map((f) => f.path), ['mmproj-Qwen4-35B-A3B-BF16.gguf'])
})

test('origins: a same-named file of another size is never overwritten — the owner-qualified directory is used', () => {
  const sizes = { 'Qwen4-35B-A3B-GGUF/Qwen4-35B-A3B-Q4_K_M.gguf': 12345 }
  const cp = planOrigins(PLAN, PKG, 's', (rel) => sizes[rel] ?? null).find((o) => o.origin === 'checkpoint')
  assert.equal(cp.dir, 'loom-fun__Qwen4-35B-A3B-GGUF')
  assert.equal(cp.missing.length, 2)
})

test('loom-fetch progress lines become phase, percent and file count', () => {
  assert.deepEqual(parseFetchLine('loom-fetch  Download  [#...........]  13%  4.6 GiB / 33.5 GiB  15/16 files'), {
    phase: 'Download',
    pct: 13,
    files: '15/16',
  })
  assert.deepEqual(parseFetchLine('loom-fetch  Complete  17/17 files'), { phase: 'Complete', pct: null, files: '17/17' })
  assert.equal(parseFetchLine('something else'), null)
})

test('README performance: a Strix Halo section, or a single-GPU table under Performance', () => {
  const multi = `---\nbase_model: loom-fun/Qwen4-35B-A3B-GGUF\n---\n## Performance vs llama.cpp\n\n### Strix Halo (gfx1151)\n\n| metric | Loom | margin |\n|---|---|---|\n| decode tok/s, short prompt | 96.0 | +94 % |\n| prefill tok/s, 8k document | 3271.6 | +222 % |\n\n### Radeon AI PRO R9700\n\n| decode tok/s, short prompt | 160.3 | +57 % |\n`
  assert.deepEqual(parseStrixPerformance(multi).map((r) => r.value), ['96.0', '3271.6'])
  assert.equal(parseBaseModel(multi), 'loom-fun/Qwen4-35B-A3B-GGUF')
  const single = `## Performance vs llama.cpp\n\n| metric | Loom |\n|---|---|\n| decode tok/s, short prompt, greedy | 76.2 | +57 % |\n\n### Concurrency 32 and 64\n| 32 | Loom | 421.6 |\n`
  assert.deepEqual(parseStrixPerformance(single), [{ metric: 'decode tok/s, short prompt, greedy', value: '76.2', margin: '+57 %' }])
  assert.deepEqual(parseStrixPerformance('# nothing'), [])
})

test('only loom-fun repositories, plain package names', () => {
  assert.equal(checkLoomRepo(PKG), PKG)
  for (const bad of ['someone/x-loom', 'loom-fun/../x', 'loom-fun/a b', 'loom-fun']) assert.throws(() => checkLoomRepo(bad), /loom-fun/)
  assert.equal(defaultPackageName(PKG), 'Qwen-Qwen4-35B-A3B')
  assert.equal(checkPackageName('Qwen4-Q6'), 'Qwen4-Q6')
  for (const bad of ['../x', 'a/b', '.hidden', 'x.', '']) assert.throws(() => checkPackageName(bad), /Paketname/)
})

test('the fetch container gets the tree writable, its origins and scratch below it, and no more', () => {
  const argv = buildLoomFetchArgv({
    image: 'img',
    modelsDir: '/m',
    repo: PKG,
    preset: 'chat',
    output: 'loom/Qwen4',
    origins: { checkpoint: 'Qwen4-35B-A3B-GGUF', model: '.loom-fetch/j/model' },
    scratch: '.loom-fetch/j',
    name: 'shx-loom-fetch-j',
    tokenFile: '/state/t.token',
  })
  for (const expected of [
    '--cap-drop=all',
    '--security-opt=no-new-privileges',
    '/m:/workspace/models:z',
    '/state/t.token:/run/secrets/hf-token:ro,z',
    'HF_TOKEN_PATH=/run/secrets/hf-token',
    'HF_HOME=/workspace/models/.loom-fetch/j/hf',
    'HOME=/workspace/models/.loom-fetch/j',
    `huggingface:${PKG}:chat`,
    '--output=/workspace/models/loom/Qwen4',
    '--origin=checkpoint=/workspace/models/Qwen4-35B-A3B-GGUF',
    '--origin=model=/workspace/models/.loom-fetch/j/model',
  ]) {
    assert.ok(argv.includes(expected), `${expected} fehlt in ${argv.join(' ')}`)
  }
  assert.ok(!argv.some((a) => /--device|seccomp/.test(a)), 'no GPU for a download')
  const planArgv = buildLoomPlanArgv({ image: 'img', repo: PKG })
  assert.ok(planArgv.includes('--dry-run') && !planArgv.includes('-v'), 'the plan mounts nothing')
  assert.ok(planArgv.includes('HF_HOME=/tmp/hf') && planArgv.includes('HOME=/tmp'), 'a writable home without capabilities')
})

function tree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shx-loomfetch-'))
  const pkg = path.join(root, 'loom', 'Qwen4')
  fs.mkdirSync(path.join(pkg, 'parameter'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'model.json'), JSON.stringify({ model: { id: 'q' }, presets: { chat: {} } }))
  fs.writeFileSync(path.join(pkg, 'parameter', 'Qwen4-Q4_K_M.gguf'), 'GGUF')
  fs.mkdirSync(path.join(root, 'Plain-GGUF'))
  fs.writeFileSync(path.join(root, 'Plain-GGUF', 'plain-Q4_K_M.gguf'), 'GGUF')
  return { root, pkg }
}

test("a package's GGUFs are not listed as llama.cpp models", async () => {
  const { root } = tree()
  invalidateModelCache()
  const scan = await scanModels(root, { force: true })
  const names = JSON.stringify(scan)
  assert.ok(names.includes('plain-Q4_K_M.gguf'))
  assert.ok(!names.includes('Qwen4-Q4_K_M.gguf'), 'package GGUF hidden')
})

test('a package in use is not deleted; an unused one is, and only it', () => {
  const { root, pkg } = tree()
  const ctx = { settings: { modelsDir: root }, jobs: { list: () => [] } }
  assert.throws(
    () => deleteLoomPackage(ctx, 'loom/Qwen4', [{ name: 'q', engine: 'loom', modelPath: 'loom/Qwen4' }]),
    /benutzt/,
  )
  assert.ok(fs.existsSync(pkg))
  assert.throws(() => deleteLoomPackage(ctx, 'Plain-GGUF', []), /Kein Loom-Paket/)
  assert.deepEqual(deleteLoomPackage(ctx, 'loom/Qwen4', [{ name: 'l', engine: 'llama', modelPath: 'loom/Qwen4' }]), { removed: 'loom/Qwen4' })
  assert.ok(!fs.existsSync(pkg))
  assert.ok(fs.existsSync(path.join(root, 'Plain-GGUF', 'plain-Q4_K_M.gguf')))
})
