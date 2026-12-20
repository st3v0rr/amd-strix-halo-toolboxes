import fsp from 'node:fs/promises'
import path from 'node:path'

import express from 'express'
import { z } from 'zod'

import { badRequest, conflict, notFound } from '../lib/errors.js'
import { loomPackageInfo, searchLoomCatalog } from '../loom/catalog.js'
import { analyzeConversion, startLoomConvert } from '../loom/convert.js'
import { deleteLoomPackage, startLoomFetch } from '../loom/fetch.js'
import { scanLoomPackages } from '../loom/packages.js'
import { q, validate } from '../lib/validate.js'
import { startDownload } from '../models/download.js'
import { estimateVram } from '../models/estimator.js'
import { listGgufFiles, searchRepos } from '../models/hfapi.js'
import { safeResolve } from '../models/paths.js'
import { diskUsage, invalidateModelCache, scanModels } from '../models/scan.js'
import { listServers, stopServer } from '../podman/servers.js'

const loomFetchBody = z.object({
  repo: z.string().min(1).max(200),
  preset: z.string().max(100).optional(),
  name: z.string().max(100).optional(),
})
const loomConvertBody = z.object({
  repo: z.string().min(1).max(200),
  preset: z.string().max(100).optional(),
  source: z.string().min(1).max(1000),
  name: z.string().max(100).optional(),
  verify: z.boolean().optional(),
})
const loomPathQuery = z.object({ path: z.string().min(1).max(1000) })
const loomRepoQuery = z.object({ repo: z.string().min(1).max(200) })
const loomSearchQuery = z.object({ q: z.string().max(100).optional() })

const deleteQuery = z.object({
  key: z.string().min(1),
  force: z.coerce.boolean().default(false),
})

const estimateQuery = z.object({
  path: z.string().min(1),
  contexts: z.string().optional(),
  overhead: z.coerce.number().min(0).max(64).default(2),
})

const searchQuery = z.object({
  q: z.string().min(1).max(200),
  limit: z.coerce.number().int().min(1).max(50).default(30),
})

const filesQuery = z.object({
  repo: z.string().min(1).max(200),
  revision: z.string().min(1).max(100).default('main'),
})

const downloadBody = z.object({
  repo: z.string().min(1).max(200),
  revision: z.string().min(1).max(100).default('main'),
  include: z.array(z.string().min(1)).min(1).max(500),
  targetSubdir: z.string().min(1).max(200).optional(),
})

export function modelRoutes(ctx) {
  const router = express.Router()
  const modelsDir = () => ctx.settings.modelsDir

  router.get('/', async (req, res, next) => {
    try {
      const [scan, disk] = await Promise.all([scanModels(modelsDir()), diskUsage(modelsDir())])
      res.json({ modelsDir: modelsDir(), ...scan, disk })
    } catch (err) {
      next(err)
    }
  })

  /**
   * The Loom packages in the model tree: what a Loom server can start from.
   * Read fresh each time — a package appears when loom-fetch finishes.
   */
  router.get('/loom', (req, res, next) => {
    try {
      res.json({ modelsDir: modelsDir(), packages: scanLoomPackages(modelsDir()) })
    } catch (err) {
      next(err)
    }
  })

  /** Packages one can install: loom-fun's for the Strix Halo, from Hugging Face. */
  router.get('/loom/catalog', validate({ query: loomSearchQuery }), async (req, res, next) => {
    try {
      res.json({ packages: await searchLoomCatalog(ctx.config.data.hfToken || '', req.query.q ?? '') })
    } catch (err) {
      next(err)
    }
  })

  /** One package's presets, model and measured throughput, before fetching it. */
  router.get('/loom/info', validate({ query: loomRepoQuery }), async (req, res, next) => {
    try {
      res.json({ package: await loomPackageInfo(ctx.config.data.hfToken || '', req.query.repo) })
    } catch (err) {
      next(err)
    }
  })

  /** Install a package below loom/ as a job; its large files come through hf download. */
  router.post('/loom/fetch', validate({ body: loomFetchBody }), async (req, res, next) => {
    try {
      const job = await startLoomFetch(ctx, req.body)
      res.status(202).json({ jobId: job.id, job: job.toJSON() })
    } catch (err) {
      next(err)
    }
  })

  /**
   * Start an interrupted package fetch again. The large files already in the
   * tree are reused, so it picks up where the downloads stood.
   */
  router.post('/loom/fetch/:id/resume', async (req, res, next) => {
    try {
      const previous = ctx.jobs.get(req.params.id)
      if (previous.type !== 'loom-fetch') throw badRequest('Dieser Job holt kein Loom-Paket.')
      if (!previous.finished) throw conflict('Dieser Job läuft noch — er muss nicht fortgesetzt werden.')
      const { repo, preset = '', output } = previous.meta ?? {}
      if (!repo || !output) throw badRequest('Zu diesem Job sind keine Angaben gespeichert. Bitte das Paket neu wählen.')
      const job = await startLoomFetch(ctx, { repo, preset, name: output.split('/').pop() })
      ctx.jobs.cancel(previous.id)
      res.status(202).json({ jobId: job.id, job: job.toJSON() })
    } catch (err) {
      next(err)
    }
  })

  /**
   * Whether a GGUF of one's own fits a package as template, and how: same
   * layout (copied, lossless), other types (requantized) or not at all. Reads
   * headers only — the template's over Range requests, the source's from disk.
   */
  router.post('/loom/convert/check', validate({ body: loomConvertBody }), async (req, res, next) => {
    try {
      const { _internal, ...analysis } = await analyzeConversion(ctx, req.body)
      res.json({ analysis })
    } catch (err) {
      next(err)
    }
  })

  /** Make the package as a job: write the source in the template's layout, check it, install it. */
  router.post('/loom/convert', validate({ body: loomConvertBody.extend({ name: z.string().min(1).max(100) }) }), async (req, res, next) => {
    try {
      const job = await startLoomConvert(ctx, req.body)
      res.status(202).json({ jobId: job.id, job: job.toJSON() })
    } catch (err) {
      next(err)
    }
  })

  router.post('/loom/convert/:id/resume', async (req, res, next) => {
    try {
      const previous = ctx.jobs.get(req.params.id)
      if (previous.type !== 'loom-convert') throw badRequest('Dieser Job erstellt kein Loom-Paket.')
      if (!previous.finished) throw conflict('Dieser Job läuft noch.')
      const { repo, preset, source, output, verify } = previous.meta ?? {}
      if (!repo || !source || !output) throw badRequest('Zu diesem Job sind keine Angaben gespeichert.')
      const job = await startLoomConvert(ctx, { repo, preset, source, name: output.split('/').pop(), verify })
      ctx.jobs.cancel(previous.id)
      res.status(202).json({ jobId: job.id, job: job.toJSON() })
    } catch (err) {
      next(err)
    }
  })

  router.delete('/loom', validate({ query: loomPathQuery }), async (req, res, next) => {
    try {
      res.json(deleteLoomPackage(ctx, req.query.path, await listServers()))
    } catch (err) {
      next(err)
    }
  })

  router.post('/refresh', async (req, res, next) => {
    try {
      invalidateModelCache()
      const [scan, disk] = await Promise.all([
        scanModels(modelsDir(), { force: true }),
        diskUsage(modelsDir()),
      ])
      res.json({ modelsDir: modelsDir(), ...scan, disk })
    } catch (err) {
      next(err)
    }
  })

  router.delete('/', validate({ query: deleteQuery }), async (req, res, next) => {
    try {
      const { key, force } = q(req)
      const { groups, projectors } = await scanModels(modelsDir(), { force: true })
      // A projector is keyed by its path and is always a single file, so it
      // takes the same shape as a one-file group and the rest of this handler
      // needs no special case.
      const projector = projectors.find((p) => p.rel === key)
      const group =
        groups.find((g) => g.key === key) ??
        (projector ? { files: [projector.rel], dir: projector.dir } : null)
      if (!group) throw notFound(`Kein Modell mit dem Schlüssel '${key}'.`)

      // Deleting a model out from under a running server would leave it in a
      // restart loop, so refuse unless the caller explicitly asks us to stop it.
      // A projector counts as in use the same way — pulling it out from under a
      // vision server breaks it on the next restart.
      const servers = await listServers()
      const users = servers.filter(
        (s) => group.files.includes(s.modelPath) || group.files.includes(s.mmprojPath),
      )
      if (users.length && !force) {
        throw conflict(
          `Die Datei wird von ${users.map((s) => `'${s.name}'`).join(', ')} verwendet.`,
          { servers: users.map((s) => s.name) },
        )
      }
      for (const server of users) {
        await stopServer(server.name)
      }

      let freed = 0
      for (const rel of group.files) {
        const abs = safeResolve(modelsDir(), rel)
        try {
          const stat = await fsp.stat(abs)
          freed += stat.size
          await fsp.rm(abs)
        } catch (err) {
          if (err.code !== 'ENOENT') throw err
        }
      }

      await pruneEmptyDirs(modelsDir(), group.dir)
      invalidateModelCache()

      res.json({ deleted: group.files, freedBytes: freed, stoppedServers: users.map((s) => s.name) })
    } catch (err) {
      next(err)
    }
  })

  router.get('/estimate', validate({ query: estimateQuery }), async (req, res, next) => {
    try {
      const { path: rel, contexts, overhead } = q(req)
      const abs = safeResolve(modelsDir(), rel, { mustExist: true })
      const list = (contexts ?? '')
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isInteger(n) && n > 0)
      res.json(await estimateVram(abs, { contexts: list, overhead }))
    } catch (err) {
      next(err)
    }
  })

  router.get('/hf/search', validate({ query: searchQuery }), async (req, res, next) => {
    try {
      const { q: query, limit } = q(req)
      res.json({ results: await searchRepos(query, ctx.config.data.hfToken, limit) })
    } catch (err) {
      next(err)
    }
  })

  router.get('/hf/files', validate({ query: filesQuery }), async (req, res, next) => {
    try {
      const { repo, revision } = q(req)
      res.json(await listGgufFiles(repo, ctx.config.data.hfToken, revision))
    } catch (err) {
      next(err)
    }
  })

  router.post('/downloads', validate({ body: downloadBody }), async (req, res, next) => {
    try {
      const job = await startDownload(ctx, req.body)
      res.status(202).json({ jobId: job.id, job: job.toJSON() })
    } catch (err) {
      next(err)
    }
  })

  /**
   * Start a finished-but-incomplete download over again.
   *
   * The job's `meta` holds everything the first attempt was given, and `hf`
   * picks partial files back up, so resuming is just the same command once
   * more. The old entry is dismissed afterwards rather than left next to the
   * new one.
   */
  router.post('/downloads/:id/resume', async (req, res, next) => {
    try {
      const previous = ctx.jobs.get(req.params.id)
      if (previous.type !== 'model-download') {
        throw badRequest('Dieser Job ist kein Modell-Download.')
      }
      if (!previous.finished) {
        throw conflict('Dieser Download läuft noch — er muss nicht fortgesetzt werden.')
      }
      const { repo, revision = 'main', include, targetSubdir } = previous.meta ?? {}
      if (!repo || !Array.isArray(include) || include.length === 0) {
        throw badRequest(
          'Zu diesem Job sind keine Download-Angaben gespeichert. Bitte das Modell neu auswählen.',
        )
      }

      const job = await startDownload(ctx, { repo, revision, include, targetSubdir })
      ctx.jobs.cancel(previous.id)
      res.status(202).json({ jobId: job.id, job: job.toJSON() })
    } catch (err) {
      next(err)
    }
  })

  return router
}

/** Remove directories that a delete left empty, stopping below the root. */
async function pruneEmptyDirs(root, relDir) {
  const absRoot = path.resolve(root)
  let current = path.resolve(absRoot, relDir)
  while (current !== absRoot && current.startsWith(absRoot + path.sep)) {
    let entries
    try {
      entries = await fsp.readdir(current)
    } catch {
      return
    }
    if (entries.length > 0) return
    try {
      await fsp.rmdir(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}
