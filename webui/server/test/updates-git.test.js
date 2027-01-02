import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { lastFetchAt } from '../src/updates/git.js'

function hasGit() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

test(
  'the last check is the mtime of FETCH_HEAD, or null before the first fetch',
  { skip: !hasGit() },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shx-git-'))
    try {
      execFileSync('git', ['init', '--quiet', root])
      assert.equal(await lastFetchAt(root), null)

      const when = new Date('2027-01-02T14:05:00Z')
      const fetchHead = path.join(root, '.git', 'FETCH_HEAD')
      fs.writeFileSync(fetchHead, '')
      fs.utimesSync(fetchHead, when, when)
      assert.equal(await lastFetchAt(root), when.toISOString())
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  },
)

test('outside a repository there is no last check', { skip: !hasGit() }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shx-nogit-'))
  try {
    assert.equal(await lastFetchAt(dir), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
