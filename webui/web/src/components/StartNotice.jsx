import { useQuery } from '@tanstack/react-query'
import { Link } from 'react-router-dom'

import { get } from '../api/client.js'
import { startNotice } from './startNotice.js'
import { CheckboxField } from './ui.jsx'

/**
 * The one notice every start dialog shows, from the same server list the
 * Servers page polls: whether a server of this kind already runs, and — as
 * the thing that would actually make the start fail — whether the chosen host
 * port is taken.
 */
export function useStartNotice(choice) {
  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => get('/servers'),
  })
  return startNotice(servers.data?.servers, choice)
}

/**
 * @param {object} props
 * @param {{running: object[], portTakenBy: object|null}} props.notice from useStartNotice
 * @param {number|string} props.port the chosen host port
 * @param {string|null} [props.conflictName] a server of the chosen name, once the start was refused
 * @param {boolean} [props.replace]
 * @param {(value: boolean) => void} [props.onReplace] absent: this kind is never replaced directly
 * @param {() => void} props.onClose a link leaves the dialog
 */
export function StartNotice({ notice, port, conflictName, replace, onReplace, onClose }) {
  const link = (server) => (
    <Link to={`/servers/${encodeURIComponent(server.name)}`} onClick={onClose}>
      {server.name}
    </Link>
  )

  // What to do about a server of the chosen name: replace it here, or —
  // where that is not allowed — remove it on its own page first.
  const resolution = conflictName ? (
    onReplace ? (
      <CheckboxField
        label="Stop and remove the existing server, then start this one"
        checked={Boolean(replace)}
        onChange={onReplace}
      />
    ) : (
      <span>
        It is not replaced directly: open {link({ name: conflictName })}, remove it there, then start again.
      </span>
    )
  ) : null
  // A name clash with a running server belongs to the "Already running" line
  // rather than to a second notice about the same container.
  const clashRunning = notice.running.some((s) => s.name === conflictName)

  return (
    <>
      {notice.portTakenBy ? (
        <div className="alert alert-danger small">
          <strong>Port conflict:</strong> Port {port} is in use by {link(notice.portTakenBy)}. Choose another
          host port.
        </div>
      ) : null}

      {notice.running.length > 0 ? (
        <div className={`alert small stack-sm ${clashRunning ? 'alert-warn' : 'alert-info'}`}>
          <span>
            Already running:{' '}
            {notice.running.map((server, i) => (
              <span key={server.name}>
                {i > 0 ? ', ' : ''}
                {link(server)}
                {server.hostPort ? ` (port ${server.hostPort})` : ''}
              </span>
            ))}
          </span>
          {clashRunning ? resolution : null}
        </div>
      ) : null}

      {conflictName && !clashRunning ? (
        <div className="alert alert-warn small stack-sm">
          <span>A server named “{conflictName}” already exists.</span>
          {resolution}
        </div>
      ) : null}
    </>
  )
}
