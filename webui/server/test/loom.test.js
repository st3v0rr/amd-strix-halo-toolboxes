import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { ENGINE, LABEL, ROLE } from '../../shared/constants.js'
import { kindOfRef } from '../src/images/catalog.js'
import {
  checkLoomPackage,
  loomKeyPath,
  readLoomKey,
  removeLoomKey,
  scanLoomPackages,
  writeLoomKey,
} from '../src/loom/packages.js'
import { buildLoomRunArgv } from '../src/podman/argv.js'
import { buildLabels, buildLoomLabels, parseLabels } from '../src/podman/labels.js'
import { profileFromContainer, specFromProfile } from '../src/podman/servers.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'shx-loom-'))

function makePackage(root, rel, { presets = { chat: {} }, id = 'Qwen/Qwen4-35B-A3B', weights = 1000 } = {}) {
  const dir = path.join(root, rel)
  fs.mkdirSync(path.join(dir, 'parameter'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'model.json'), JSON.stringify({ schema_version: 1, model: { id, name: 'Qwen4' }, presets }))
  fs.writeFileSync(path.join(dir, 'parameter', 'm.gguf'), Buffer.alloc(weights))
  return dir
}

test('the catalog knows the loom image as its own kind', () => {
  assert.equal(kindOfRef('docker.io/st3v0rr/amd-strix-halo-toolboxes:loom'), 'loom')
  assert.equal(kindOfRef('docker.io/st3v0rr/amd-strix-halo-toolboxes:vulkan-radv'), 'llama')
  assert.equal(kindOfRef('docker.io/someone/else:latest'), null)
})

test('packages are found in the tree, with presets and weight size', () => {
  const root = tmp()
  makePackage(root, 'loom/Qwen4-35B-A3B', { weights: 4096 })
  makePackage(root, 'loom/group/Other', { presets: { chat: {}, 'chat-1m': {} }, id: 'x/other' })
  fs.mkdirSync(path.join(root, 'Some-GGUF'), { recursive: true })
  fs.writeFileSync(path.join(root, 'Some-GGUF', 'model.json'), '{"not": "a card"}')
  const found = scanLoomPackages(root)
  assert.deepEqual(
    found.map((p) => [p.path, p.id, p.presets.join(','), p.sizeBytes]),
    [
      ['loom/group/Other', 'x/other', 'chat,chat-1m', 1000],
      ['loom/Qwen4-35B-A3B', 'Qwen/Qwen4-35B-A3B', 'chat', 4096],
    ],
  )
})

test('a package check takes its one preset, wants a choice among several, and refuses a missing one', () => {
  const root = tmp()
  makePackage(root, 'loom/one')
  makePackage(root, 'loom/two', { presets: { chat: {}, 'chat-1m': {} } })
  assert.deepEqual(checkLoomPackage(root, 'loom/one').rel, 'loom/one')
  assert.equal(checkLoomPackage(root, 'loom/one/model.json').rel, 'loom/one')
  assert.equal(checkLoomPackage(root, 'loom/two', 'chat-1m').preset, 'chat-1m')
  assert.throws(() => checkLoomPackage(root, 'loom/two'), /mehrere Presets/)
  assert.throws(() => checkLoomPackage(root, 'loom/one', 'nope'), /kein Preset 'nope'/)
  assert.throws(() => checkLoomPackage(root, 'loom/missing'), /Kein Loom-Paket/)
  assert.throws(() => checkLoomPackage(root, '../outside'), /\.\./)
})

test('key files are 0600 in a 0700 directory, replaced whole, and removable', () => {
  const dir = path.join(tmp(), 'loom-keys')
  const file = writeLoomKey('qwen4', 'first', dir)
  assert.equal(file, loomKeyPath('qwen4', dir))
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  assert.equal(readLoomKey('qwen4', dir), 'first')
  writeLoomKey('qwen4', 'second', dir)
  assert.equal(readLoomKey('qwen4', dir), 'second')
  assert.deepEqual(fs.readdirSync(dir), ['qwen4.key'], 'no temp file left behind')
  removeLoomKey('qwen4', dir)
  assert.equal(readLoomKey('qwen4', dir), '')
})

test('the loom argv serves the package under the container name, with the preset only when chosen', () => {
  const base = {
    containerName: 'q',
    image: 'img',
    hostPort: 12000,
    modelsDir: '/m',
    modelPath: 'loom/pkg',
    keyFile: '/k/q.key',
    extraArgs: '--workers=4',
  }
  const argv = buildLoomRunArgv(base)
  assert.ok(argv.includes('MODEL_PATH=/workspace/models/loom/pkg'))
  assert.ok(argv.includes('LOOM_MODEL_NAME=q'))
  assert.ok(!argv.some((a) => a.startsWith('LOOM_PRESET=')))
  assert.deepEqual(argv.slice(-2), ['img', '--workers=4'], 'extra args go to loom-serve, after the image')
  assert.ok(buildLoomRunArgv({ ...base, loomPreset: 'chat-1m' }).includes('LOOM_PRESET=chat-1m'))
})

test('labels: a loom server is a server with engine loom; old and llama containers read as llama', () => {
  const loom = parseLabels(buildLoomLabels({ modelPath: 'loom/pkg', image: 'i', hostPort: 1, loomPreset: 'chat' }))
  assert.equal(loom.role, ROLE.server)
  assert.equal(loom.engine, ENGINE.loom)
  assert.equal(loom.loomPreset, 'chat')
  assert.equal(loom.ctxSize, null, 'no llama fields on a loom server')
  const llama = parseLabels(buildLabels({ modelPath: 'a.gguf', image: 'i', ctxSize: 1, gpuLayers: 1, threads: 1, hostPort: 1 }))
  assert.equal(llama.engine, ENGINE.llama)
  assert.equal(parseLabels({ [LABEL.managed]: 'true' }).engine, ENGINE.llama, 'no label: a llama-server')
  assert.equal(parseLabels({ [LABEL.role]: ROLE.media }).engine, null, 'only servers have an engine')
})

test('a loom container round-trips into a profile and the profile back into a start spec', () => {
  const server = {
    name: 'q',
    ...parseLabels(buildLoomLabels({ modelPath: 'loom/pkg', image: 'img', hostPort: 12000, loomPreset: '' })),
    hostPort: 12000,
    command: [],
  }
  const profile = profileFromContainer(server)
  assert.equal(profile.engine, ENGINE.loom)
  assert.equal(profile.modelPath, 'loom/pkg')
  assert.equal(profile.apiKey, '', 'the key comes from the key file, filled in by the route')
  const spec = specFromProfile({ ...profile, id: 'p1', apiKey: 'k' })
  assert.equal(spec.engine, ENGINE.loom)
  assert.equal(spec.loomPreset, '')
  assert.equal(spec.profileId, 'p1')
  assert.equal(specFromProfile({ name: 'x' }).engine, ENGINE.llama, 'old profiles are llama')
})

test('a profile start keeps projector and speculative decoding (they were dropped on one path)', () => {
  const spec = specFromProfile({ name: 'x', mmprojPath: 'mm.gguf', specType: 'draft-mtp', specDraftNMax: 2 })
  assert.equal(spec.mmprojPath, 'mm.gguf')
  assert.equal(spec.specType, 'draft-mtp')
  assert.equal(spec.specDraftNMax, 2)
})
