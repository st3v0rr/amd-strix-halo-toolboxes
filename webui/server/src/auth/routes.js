import express from 'express'
import { z } from 'zod'

import { AUTH_COOKIE, MIN_PASSWORD_LENGTH, USERNAME_RE } from '../../../shared/constants.js'
import { badRequest, unauthorized } from '../lib/errors.js'
import { registerSecret, unregisterSecret } from '../lib/redact.js'
import { validate } from '../lib/validate.js'
import { cookieOptions, makeLoginLimiter, requireAuth, requireSession } from './middleware.js'
import { generatePassword, hashPassword, verifyPassword } from './password.js'
import { TOKEN_TTL_SECONDS, generateSecret, signToken } from './tokens.js'

const loginBody = z.object({
  username: z.string().min(1).max(128).optional(),
  password: z.string().min(1).max(1024),
})

/**
 * One endpoint for both, because both need the same proof: the current
 * password. Splitting them would mean typing it twice to change both.
 */
const accountBody = z
  .object({
    currentPassword: z.string().min(1).max(1024),
    username: z
      .string()
      .regex(USERNAME_RE, {
        message:
          'Allowed are letters, digits and . _ - @ + (at most 64 characters, no spaces).',
      })
      .optional(),
    newPassword: z
      .string()
      .min(MIN_PASSWORD_LENGTH, { message: `At least ${MIN_PASSWORD_LENGTH} characters.` })
      .max(1024)
      .optional(),
  })
  .refine((body) => body.username !== undefined || body.newPassword !== undefined, {
    message: 'A new username or a new password must be given.',
  })

export function authRoutes(ctx) {
  const router = express.Router()
  const login = makeLoginLimiter()
  const auth = requireAuth(ctx.getConfig)
  const sessionOnly = [auth, requireSession]

  router.post('/login', login.limiter, validate({ body: loginBody }), async (req, res, next) => {
    try {
      const config = ctx.config.data
      if (!config.passwordHash) {
        throw badRequest(
          'No password is set yet. Run webui/install.sh or set one with webui/scripts/shx-passwd.',
        )
      }

      await login.penalty()
      const { username, password } = req.body
      const userOk = !username || username === config.username
      const passOk = await verifyPassword(password, config.passwordHash)

      if (!userOk || !passOk) {
        login.noteFailure()
        ctx.log.warn(`Failed sign-in attempt from ${req.ip}`)
        throw unauthorized('Username or password is wrong.')
      }

      login.noteSuccess()
      const token = await signToken(config.jwtSecret, { sub: config.username })
      res.cookie(AUTH_COOKIE, token, cookieOptions(req))
      res.json({
        username: config.username,
        expiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString(),
      })
    } catch (err) {
      next(err)
    }
  })

  router.post('/logout', (req, res) => {
    res.clearCookie(AUTH_COOKIE, { ...cookieOptions(req), maxAge: undefined })
    res.json({ ok: true })
  })

  router.get('/me', auth, (req, res) => {
    res.json({
      username: req.user.username,
      expiresAt: new Date(req.user.expiresAt * 1000).toISOString(),
    })
  })

  router.post('/account', sessionOnly, validate({ body: accountBody }), async (req, res, next) => {
    try {
      const config = ctx.config.data
      const ok = await verifyPassword(req.body.currentPassword, config.passwordHash)
      if (!ok) {
        // Rate-limited like a login: this endpoint verifies a password too, so
        // it would otherwise be the softer way to guess one.
        login.noteFailure()
        ctx.log.warn(`Failed account change from ${req.ip}`)
        throw unauthorized('The current password is wrong.')
      }

      // `config` is a live reference to the store's data, so anything we want
      // to compare against has to be captured before the update below.
      const previousUsername = config.username
      const username = req.body.username ?? previousUsername
      const changingPassword = req.body.newPassword !== undefined

      const changed = [
        username !== previousUsername ? 'Username' : null,
        changingPassword ? 'Password' : null,
      ].filter(Boolean)

      // Resubmitting the unchanged name with no new password changes nothing.
      // Saying so beats invalidating every session for a no-op.
      if (changed.length === 0) {
        throw badRequest('Nothing changes: the username is already set to this.')
      }

      const hash = changingPassword ? await hashPassword(req.body.newPassword) : config.passwordHash

      // Second-resolution timestamps are what the JWT `iat` claim carries, so
      // the cutoff has to be in the same unit.
      const now = Math.floor(Date.now() / 1000)

      await ctx.config.update((c) => {
        c.username = username
        c.passwordHash = hash
        c.credentialsChangedAt = now
        return c
      })
      await ctx.config.flush()

      ctx.log.info(`${changed.join(' and ')} changed.`)

      // Every previously issued token is now older than credentialsChangedAt,
      // including this request's — so hand out a fresh one rather than logging
      // the user out of the tab they are working in.
      const token = await signToken(config.jwtSecret, { sub: username })
      res.cookie(AUTH_COOKIE, token, cookieOptions(req))

      res.json({
        username,
        changed,
        expiresAt: new Date(Date.now() + TOKEN_TTL_SECONDS * 1000).toISOString(),
      })
    } catch (err) {
      next(err)
    }
  })

  // Rotating the secret invalidates every issued token, including our own.
  router.post('/rotate-secret', sessionOnly, async (req, res, next) => {
    try {
      const old = ctx.config.data.jwtSecret
      const secret = generateSecret()
      await ctx.config.update((c) => {
        c.jwtSecret = secret
        c.credentialsChangedAt = Math.floor(Date.now() / 1000)
        return c
      })
      unregisterSecret(old)
      registerSecret(secret)
      res.clearCookie(AUTH_COOKIE, { ...cookieOptions(req), maxAge: undefined })
      ctx.log.info('JWT secret rotated, all sessions were signed out.')
      res.json({ ok: true })
    } catch (err) {
      next(err)
    }
  })

  return router
}

export { generatePassword }
