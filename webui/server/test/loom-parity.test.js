/**
 * Parity with the documented Loom command.
 *
 * toolboxes_loom/README.md ("Running it") is the reference for how a Loom
 * server runs: llama-server's devices, groups and restart policy, plus no
 * capabilities, no privilege escalation, the model tree read-only and the key
 * as a read-only file. This reads that block and holds buildLoomRunArgv to
 * every flag in it, and to nothing beyond labels — so a flag that weakens the
 * container cannot slip in on either side unnoticed. The environment it sets
 * is checked against what the image's entrypoint actually reads.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildLoomLabels } from '../src/podman/labels.js'
import { buildLoomRunArgv } from '../src/podman/argv.js'
import { loomKeyPath } from '../src/loom/packages.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const loomDir = path.resolve(here, '../../../toolboxes_loom')
const readme = fs.readFileSync(path.join(loomDir, 'README.md'), 'utf8')
const entrypoint = fs.readFileSync(path.join(loomDir, 'entrypoint.sh'), 'utf8')

function documentedCommand() {
  const block = /## Running it[\s\S]*?```bash\n([\s\S]*?)```/.exec(readme)?.[1]
  assert.ok(block, 'README has a "Running it" bash block')
  const line = block.replace(/\\\n/g, ' ').split('\n').find((l) => l.trim().startsWith('podman run'))
  assert.ok(line, 'the block contains a podman run')
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]).slice(2)
}

function normalize(argv) {
  const VALUED = new Set(['--name', '--device', '--group-add', '--security-opt', '--cap-drop', '-p', '-e', '-v', '--label', '--restart'])
  const pairs = []
  let i = 0
  while (i < argv.length - 1) {
    const token = argv[i]
    const eq = token.startsWith('--') ? token.indexOf('=') : -1
    if (eq > 0) {
      pairs.push([token.slice(0, eq), token.slice(eq + 1)])
      i += 1
    } else if (VALUED.has(token)) {
      pairs.push([token, argv[i + 1]])
      i += 2
    } else {
      pairs.push([token, null])
      i += 1
    }
  }
  return { pairs, image: argv[argv.length - 1] }
}

const home = '/home/someone'
const keysDir = `${home}/.config/strix-halo-webui/loom-keys`

function documentedPairs() {
  const { pairs, image } = normalize(documentedCommand())
  return { pairs: pairs.map(([flag, value]) => [flag, value?.replaceAll('$HOME', home)]), image }
}

function ours() {
  const spec = {
    containerName: 'qwen4-loom',
    image: 'docker.io/st3v0rr/amd-strix-halo-toolboxes:loom',
    hostPort: 11434,
    modelsDir: `${home}/models`,
    modelPath: 'loom/Qwen4-35B-A3B',
    keyFile: loomKeyPath('qwen4-loom', keysDir),
  }
  const labels = buildLoomLabels({ modelPath: spec.modelPath, image: spec.image, hostPort: spec.hostPort })
  const argv = buildLoomRunArgv({ ...spec, labels })
  assert.equal(argv[0], 'run')
  return normalize(argv.slice(1))
}

const key = ([flag, value]) => `${flag} ${value ?? ''}`.trim()

test('every flag of the documented command is in ours', () => {
  const documented = documentedPairs()
  const built = ours()
  const have = new Set(built.pairs.map(key))
  for (const pair of documented.pairs) {
    assert.ok(have.has(key(pair)), `README requires "${key(pair)}", the builder does not set it`)
  }
  assert.equal(built.image, documented.image, 'same image')
})

test('ours adds nothing but labels', () => {
  const documented = new Set(documentedPairs().pairs.map(key))
  const extras = ours().pairs.filter((pair) => !documented.has(key(pair)))
  for (const [flag, value] of extras) {
    assert.equal(flag, '--label', `unerwartete Zutat: ${flag} ${value ?? ''}`)
  }
})

test('the model tree and the key are read-only, the key a file and never a value', () => {
  const flags = ours().pairs.map(key)
  assert.ok(flags.includes(`-v ${home}/models:/workspace/models:ro,z`), flags.join(' '))
  assert.ok(flags.some((f) => f.startsWith(`-v ${keysDir}/qwen4-loom.key:/run/secrets/api-key:ro`)), flags.join(' '))
  assert.ok(!flags.some((f) => /^-e API_KEY=/.test(f)), 'no key in the environment')
})

test('every variable we set is one the entrypoint reads', () => {
  const envs = ours().pairs.filter(([flag]) => flag === '-e').map(([, value]) => value.split('=')[0])
  envs.push('LOOM_PRESET') // set only for a chosen preset
  for (const name of envs) {
    assert.match(entrypoint, new RegExp(`\\$\\{?${name}\\b`), `entrypoint.sh does not read ${name}`)
  }
})
