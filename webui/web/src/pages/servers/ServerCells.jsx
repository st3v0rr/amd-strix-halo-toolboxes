import { Link } from 'react-router-dom'

import { containerState } from '../../components/status.js'
import { StateDot } from '../../components/ui.jsx'
import { plural } from '../../components/format.js'

/** What a server is, as a badge; a plain llama-server needs none. */
export function RoleBadge({ server }) {
  const label =
    server.role === 'rpc'
      ? 'RPC'
      : server.role === 'media'
        ? 'Media API'
        : server.engine === 'loom'
          ? 'Loom'
          : null
  return label ? <span className="badge badge-info">{label}</span> : null
}

/**
 * The name cell of a server table: state dot, link to the detail page, role
 * badge and — with `showState` — the state in words underneath, so it does not
 * rest on the dot's colour alone.
 */
export function ServerNameCell({ server, showState = false }) {
  const state = containerState(server.state)
  return (
    <td>
      <div className="row">
        <StateDot state={state} />
        <Link to={`/servers/${encodeURIComponent(server.name)}`}>{server.name}</Link>
        <RoleBadge server={server} />
      </div>
      {showState ? <span className="small faint">{state.label}</span> : null}
    </td>
  )
}

/** What a server serves: its model, or what the role does instead. */
export function ServerModelCell({ server }) {
  return (
    <td className="small mono">
      {server.role === 'rpc' ? (
        <span className="faint">GPU worker</span>
      ) : server.role === 'media' ? (
        <span className="faint">Image, video and speech-to-text</span>
      ) : (
        <span className="cell-path" title={server.modelPath}>
          {server.modelPath ?? '–'}
        </span>
      )}
      {server.rpcPeers?.length ? (
        <span className="small faint" title={server.rpcPeers.join(', ')}>
          + {plural(server.rpcPeers.length, 'RPC node')}
        </span>
      ) : null}
    </td>
  )
}
