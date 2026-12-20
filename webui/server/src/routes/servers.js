import express from 'express'
import { z } from 'zod'

import {
  ENGINE,
  NAME_RE,
  PORT_MAX,
  PORT_MIN,
  ROLE,
  RPC_PORT,
  SPEC_TYPES,
} from '../../../shared/constants.js'
import { mediaStartSchema } from '../config/schema.js'
import { badRequest, forbidden, notFound } from '../lib/errors.js'
import { lastEventId, openSse } from '../lib/sse.js'
import { q, validate } from '../lib/validate.js'
import { resolveMediaConfig, saveMediaConfig } from '../media/config.js'
import { invalidateMediaInventory } from '../media/models.js'
import { readLoomKey } from '../loom/packages.js'
import { clearRpcCache, rpcCacheInfo } from '../podman/cache.js'
import { logSnapshot } from '../podman/client.js'
import { attachLogClient } from '../podman/logstream.js'
import {
  createMediaServer,
  createRpcWorker,
  createServer,
  deleteServer,
  getServerDetail,
  listServers,
  profileFromContainer,
  restartServer,
  specFromProfile,
  serverHealth,
  startServer,
  stopServer,
} from '../podman/servers.js'

/** A peer is validated properly in shared/rpc.js; this only bounds the input. */
const rpcPeer = z.string().min(1).max(300)

const specSchema = z.object({
  role: z.literal(ROLE.server).optional(),
  name: z.string().regex(NAME_RE),
  image: z.string().min(1),
  modelPath: z.string().min(1),
  mmprojPath: z.string().max(1000).optional(),
  specType: z.enum(SPEC_TYPES).optional(),
  specDraftModel: z.string().max(1000).optional(),
  specDraftNMax: z.number().int().min(1).max(64).optional(),
  port: z.number().int().min(PORT_MIN).max(PORT_MAX),
  ctxSize: z.number().int().min(256).max(4_000_000),
  gpuLayers: z.number().int().min(0).max(9999),
  threads: z.number().int().min(1).max(512),
  apiKey: z.string().max(512).optional(),
  extraArgs: z.string().max(1024).optional(),
  rpcPeers: z.array(rpcPeer).max(32).optional(),
  profileId: z.string().optional(),
})

/**
 * A Loom server: a model package instead of a GGUF, a preset instead of
 * context, layers and threads. Its own schema, ahead of specSchema in the
 * union, so the engine literal decides which shape is meant.
 */
const loomSpecSchema = z.object({
  role: z.literal(ROLE.server).optional(),
  engine: z.literal(ENGINE.loom),
  name: z.string().regex(NAME_RE),
  image: z.string().min(1),
  modelPath: z.string().min(1).max(1000),
  port: z.number().int().min(PORT_MIN).max(PORT_MAX),
  apiKey: z.string().max(512).optional(),
  loomPreset: z.string().max(100).optional(),
  extraArgs: z.string().max(1024).optional(),
  profileId: z.string().optional(),
})

/**
 * An RPC worker has no model, no context and no API key — it only lends its
 * GPU. Giving it its own schema means a request that mixes the two shapes is
 * rejected rather than silently half-applied.
 */
const rpcSpecSchema = z.object({
  role: z.literal(ROLE.rpc),
  name: z.string().regex(NAME_RE),
  image: z.string().min(1),
  port: z.number().int().min(PORT_MIN).max(PORT_MAX).default(RPC_PORT),
  bindAddress: z.string().max(64).optional(),
})

const createBody = z.union([
  rpcSpecSchema.extend({ replace: z.boolean().optional() }),
  z.object({ profileId: z.string().min(1), replace: z.boolean().optional() }),
  loomSpecSchema.extend({ replace: z.boolean().optional() }),
  specSchema.extend({ engine: z.literal(ENGINE.llama).optional(), replace: z.boolean().optional() }),
])

/**
 * The media API takes the fewest of all: a name, a port and the address to
 * publish on. The image, its directories, secrets, limits and autostart keep
 * their stored settings. Validated on its
 * own rather than in the union, so a bad field is named instead of drowning in
 * "no variant matched".
 */
const mediaCreateBody = mediaStartSchema.extend({
  replace: z.boolean().optional(),
  // A key of the user's own for this start. Never stored with the settings:
  // it goes straight to the key file, and only from a browser session.
  apiKey: z.string().min(1).max(512).optional(),
})

const validateCreate = (req, res, next) =>
  validate({ body: req.body?.role === ROLE.media ? mediaCreateBody : createBody })(req, res, next)

const nameParams = z.object({ name: z.string().regex(NAME_RE) })

export function serverRoutes(ctx) {
  const router = express.Router()

  router.get('/', async (req, res, next) => {
    try {
      res.json({ servers: await listServers() })
    } catch (err) {
      next(err)
    }
  })

  /**
   * A profile body derived from a running container, ready for the profile
   * dialog. Read-only: what the user does with it is a normal POST /profiles,
   * so nothing is saved behind their back.
   */
  router.get(
    '/:name/profile-draft',
    validate({ params: nameParams }),
    async (req, res, next) => {
      try {
        const server = await getServerDetail(req.params.name)
        if (server.role === ROLE.rpc) {
          throw badRequest('Ein RPC-Worker hat keine Profil-Einstellungen.')
        }
        if (server.role === ROLE.media) {
          throw badRequest('Die Media API wird über „Media API starten“ angelegt, nicht über Profile.')
        }
        const profile = profileFromContainer(server)
        // A Loom server's key is a file of its own, not part of its command.
        if (server.engine === ENGINE.loom) profile.apiKey = readLoomKey(server.name)
        res.json({ profile })
      } catch (err) {
        next(err)
      }
    },
  )

  router.post('/', validateCreate, async (req, res, next) => {
    try {
      const { replace = false, ...rest } = req.body
      let spec = rest

      if (rest.role === ROLE.rpc) {
        const logs = []
        const result = await createRpcWorker(ctx, spec, { replace, onLog: (l) => logs.push(l) })
        res.status(201).json({ ...result, logs })
        return
      }

      // Checked as a whole with the stored settings, and stored only once the
      // container runs — a refused start leaves them as they were.
      if (rest.role === ROLE.media) {
        const { role: _role, apiKey, ...choices } = rest
        // Setting a key is for a person at the browser, as on the detail page:
        // an agent with the API token may start the service, not re-key it.
        if (apiKey !== undefined && req.user?.via !== 'session') {
          throw forbidden('Einen eigenen Schlüssel setzt nur eine angemeldete Browser-Sitzung, nicht das API-Token.')
        }
        const config = resolveMediaConfig(ctx, choices)
        const logs = []
        const result = await createMediaServer(ctx, {
          config,
          replace,
          apiKey: apiKey ?? null,
          persist: () => saveMediaConfig(ctx, config),
          onLog: (l) => logs.push(l),
        })
        invalidateMediaInventory()
        res.status(201).json({ ...result, logs })
        return
      }

      // A profile is just a stored spec; materialise it here so the podman
      // layer only ever sees one shape.
      if (rest.profileId && !rest.name) {
        const profile = ctx.profiles.data.profiles.find((p) => p.id === rest.profileId)
        if (!profile) throw notFound(`Profil ${rest.profileId} ist unbekannt.`)
        spec = specFromProfile(profile)
      }

      const logs = []
      const result = await createServer(ctx, spec, { replace, onLog: (l) => logs.push(l) })
      res.status(201).json({ ...result, logs })
    } catch (err) {
      next(err)
    }
  })

  router.get('/:name', validate({ params: nameParams }), async (req, res, next) => {
    try {
      res.json({ server: await getServerDetail(req.params.name) })
    } catch (err) {
      next(err)
    }
  })

  for (const [action, fn] of [
    ['start', (name) => startServer(ctx, name)],
    ['stop', stopServer],
    ['restart', (name) => restartServer(ctx, name)],
  ]) {
    router.post(`/:name/${action}`, validate({ params: nameParams }), async (req, res, next) => {
      try {
        res.json({ server: await fn(req.params.name) })
      } catch (err) {
        next(err)
      }
    })
  }

  router.delete('/:name', validate({ params: nameParams }), async (req, res, next) => {
    try {
      res.json(await deleteServer(req.params.name))
    } catch (err) {
      next(err)
    }
  })

  router.get('/:name/cache', validate({ params: nameParams }), async (req, res, next) => {
    try {
      res.json(await rpcCacheInfo(await getServerDetail(req.params.name)))
    } catch (err) {
      next(err)
    }
  })

  router.delete('/:name/cache', validate({ params: nameParams }), async (req, res, next) => {
    try {
      res.json(await clearRpcCache(await getServerDetail(req.params.name)))
    } catch (err) {
      next(err)
    }
  })

  router.get('/:name/health', validate({ params: nameParams }), async (req, res, next) => {
    try {
      res.json(await serverHealth(req.params.name))
    } catch (err) {
      next(err)
    }
  })

  const logsQuery = z.object({ tail: z.coerce.number().int().min(1).max(5000).default(500) })

  router.get(
    '/:name/logs',
    validate({ params: nameParams, query: logsQuery }),
    async (req, res, next) => {
      try {
        await getServerDetail(req.params.name)
        res.json({ lines: await logSnapshot(req.params.name, q(req).tail) })
      } catch (err) {
        next(err)
      }
    },
  )

  router.get('/:name/logs/events', validate({ params: nameParams }), async (req, res, next) => {
    try {
      await getServerDetail(req.params.name)
      const sse = openSse(req, res)
      const detach = attachLogClient(req.params.name, sse, lastEventId(req))
      req.on('close', detach)
    } catch (err) {
      next(err)
    }
  })

  router.use((req, res, next) => next(badRequest(`Unbekannte Server-Aktion: ${req.path}`)))

  return router
}
