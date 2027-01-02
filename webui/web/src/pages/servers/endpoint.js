/**
 * How a server is reached, worded the same on every page: its host port (with
 * the address the Media API publishes on), the port inside the container, the
 * URL a client uses, and whether a probe got an answer.
 */
import { CONTAINER_PORT, MEDIA_PORT, RPC_PORT } from '../../../../shared/constants.js'

const ALL_INTERFACES = '0.0.0.0'

/**
 * The host port as the server list and the detail page show it. The Media API
 * publishes on one address — loopback unless exposed — so that address goes in
 * front; every other server publishes on all interfaces.
 */
export function hostPortLabel(server) {
  if (server?.hostPort == null) return '–'
  if (server.role === 'media' && server.bindAddress && server.bindAddress !== ALL_INTERFACES)
    return `${server.bindAddress}:${server.hostPort}`
  return String(server.hostPort)
}

/** The port the server listens on inside its container. */
export function containerPortOf(server) {
  if (server?.role === 'rpc') return RPC_PORT
  if (server?.role === 'media') return MEDIA_PORT
  return CONTAINER_PORT
}

/** What a client connects to; `<host>` stands for this box's address. */
export function endpointLabel(server) {
  if (server.role === 'rpc') return `${server.hostPort} (RPC, not HTTP)`
  if (server.role === 'media') {
    const host = !server.bindAddress || server.bindAddress === ALL_INTERFACES ? '<host>' : server.bindAddress
    return `http://${host}:${server.hostPort}/api/v1`
  }
  return `http://<host>:${server.hostPort}/v1`
}

/**
 * A reachability probe (the server's own health check, or one RPC node's) as
 * a state for StateBadge.
 */
export function reachState(probe) {
  if (probe?.reachable) return { label: 'Reachable', tone: 'ok' }
  if (probe?.loading) return { label: 'Loading', tone: 'warn' }
  return { label: 'Unreachable', tone: 'danger' }
}

/** The role in words, for the detail page. */
export function roleLabel(server) {
  if (server.role === 'rpc') return "RPC worker (lends this box's GPU)"
  if (server.role === 'media') return 'Media API (image and video generation and speech-to-text)'
  if (server.engine === 'loom') return 'Loom server'
  return 'llama-server'
}
