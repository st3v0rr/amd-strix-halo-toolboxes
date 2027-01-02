import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { del, get, post } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { useToast } from '../components/Toast.jsx'
import { QueryState } from '../components/ui.jsx'
import { formatDate, shortImage } from '../components/format.js'
import { StartMediaApiDialog } from './StartMediaApiDialog.jsx'
import { StartRpcWorkerDialog } from './StartRpcWorkerDialog.jsx'
import { StartServerDialog } from './StartServerDialog.jsx'
import { RemoveServerDialog } from './servers/RemoveServerDialog.jsx'
import { ServerModelCell, ServerNameCell } from './servers/ServerCells.jsx'
import { hostPortLabel } from './servers/endpoint.js'

const VERB_DONE = { start: 'started', stop: 'stopped', restart: 'restarted' }

export function Servers() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [starting, setStarting] = useState(false)
  const [startingRpc, setStartingRpc] = useState(false)
  const [startingMedia, setStartingMedia] = useState(false)
  const [pendingRemove, setPendingRemove] = useState(null)

  const servers = useQuery({
    queryKey: ['servers'],
    queryFn: () => get('/servers'),
    refetchInterval: 5000,
  })

  const action = useMutation({
    mutationFn: ({ name, verb }) => post(`/servers/${encodeURIComponent(name)}/${verb}`),
    onSuccess: (_data, { name, verb }) => {
      toast.success(`Server “${name}” ${VERB_DONE[verb]}.`)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
    },
    onError: (err) => toast.error(err),
  })

  const remove = useMutation({
    mutationFn: (name) => del(`/servers/${encodeURIComponent(name)}`),
    onSuccess: (_data, name) => {
      toast.success(`Server “${name}” removed.`)
      setPendingRemove(null)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
    },
    onError: (err) => toast.error(err),
  })

  return (
    <>
      <PageHead
        title="Servers"
        description="The servers started from this interface: llama-server and Loom, RPC workers and the Media API."
      >
        <button className="btn" type="button" onClick={() => setStartingRpc(true)}>
          Start RPC worker
        </button>
        <button className="btn" type="button" onClick={() => setStartingMedia(true)}>
          Start Media API
        </button>
        <button className="btn btn-primary" type="button" onClick={() => setStarting(true)}>
          Start server
        </button>
      </PageHead>

      <QueryState
        query={servers}
        isEmpty={(data) => (data.servers ?? []).length === 0}
        empty="No servers yet. Use “Start server” to start one with llama.cpp or Loom."
      >
        {(data) => (
          <div className="card table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Model</th>
                  <th>Image</th>
                  <th className="num">Host port</th>
                  <th>Created</th>
                  <th className="actions" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {data.servers.map((server) => (
                  <tr key={server.name}>
                    <ServerNameCell server={server} showState />
                    <ServerModelCell server={server} />
                    <td className="small">{shortImage(server.image)}</td>
                    <td className="num">{hostPortLabel(server)}</td>
                    <td className="small faint nowrap">{formatDate(server.createdAt)}</td>
                    <td className="actions">
                      <div className="row-end">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={action.isPending}
                          onClick={() =>
                            action.mutate({
                              name: server.name,
                              verb: server.running ? 'stop' : 'start',
                            })
                          }
                        >
                          {server.running ? 'Stop' : 'Start'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => setPendingRemove(server.name)}
                        >
                          Remove
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </QueryState>

      {starting ? <StartServerDialog onClose={() => setStarting(false)} /> : null}
      {startingRpc ? <StartRpcWorkerDialog onClose={() => setStartingRpc(false)} /> : null}
      {startingMedia ? <StartMediaApiDialog onClose={() => setStartingMedia(false)} /> : null}

      {pendingRemove ? (
        <RemoveServerDialog
          name={pendingRemove}
          busy={remove.isPending}
          onConfirm={() => remove.mutate(pendingRemove)}
          onClose={() => setPendingRemove(null)}
        />
      ) : null}
    </>
  )
}
