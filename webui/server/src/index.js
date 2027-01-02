import { createApp } from './app.js'
import { startUpdateScheduler } from './images/service.js'
import { scheduleReconcile } from './podman/autostart.js'
import { createContext } from './context.js'
import { isMock } from './lib/exec.js'
import { log } from './lib/log.js'
import { loopbackUrl } from './mcp/routes.js'

const ctx = createContext()
const app = createApp(ctx)

const { bindAddress, port } = ctx.settings

if (!ctx.config.data.jwtSecret) {
  log.error(
    'No JWT secret configured. Run webui/install.sh — the service does not start without a secret.',
  )
  process.exit(1)
}

const server = app.listen(port, bindAddress, () => {
  // The MCP tools call the REST API over this address.
  ctx.selfUrl = loopbackUrl(server.address())
  log.info(`Strix Halo WebUI listening on http://${bindAddress}:${port}${isMock() ? ' (mock mode)' : ''}`)
  if (!ctx.config.data.passwordHash) {
    log.warn('No password is set yet — signing in is not possible at the moment.')
  }
  startUpdateScheduler(ctx)
  scheduleReconcile(ctx)
})

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log.error(`Port ${port} is already in use. Change it in the settings or stop the other service.`)
  } else {
    log.error('Server could not start', err)
  }
  process.exit(1)
})

// SSE responses keep sockets open; without an explicit close they would hold
// the shutdown until systemd's TimeoutStopSec runs out.
let shuttingDown = false
async function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  log.info(`${signal} received, shutting down…`)
  server.close()
  server.closeAllConnections?.()
  try {
    await Promise.all([ctx.config.flush(), ctx.profiles.flush(), ctx.state.flush(), ctx.media.flush()])
  } catch (err) {
    log.warn('Configuration could not be written during shutdown', err)
  }
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

process.on('unhandledRejection', (err) => {
  log.error('Unhandled promise rejection', err instanceof Error ? err : new Error(String(err)))
})
process.on('uncaughtException', (err) => {
  log.error('Uncaught exception', err)
  // systemd restarts us; carrying on with corrupt state would be worse.
  process.exit(1)
})
