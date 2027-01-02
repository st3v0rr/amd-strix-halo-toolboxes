import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import { del, get, post } from '../api/client.js'
import { PageHead } from '../components/Layout.jsx'
import { ConfirmDialog } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { QueryState } from '../components/ui.jsx'
import { shortImage } from '../components/format.js'
import { EMPTY_PROFILE, ProfileDialog } from './ProfileDialog.jsx'

export function Profiles() {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [editing, setEditing] = useState(null)
  const [pendingDelete, setPendingDelete] = useState(null)

  const profiles = useQuery({
    queryKey: ['profiles'],
    queryFn: () => get('/profiles'),
  })

  const launch = useMutation({
    mutationFn: (id) => post(`/profiles/${id}/launch`, {}),
    onSuccess: (result) => {
      toast.success(`Server “${result.name}” started.`)
      queryClient.invalidateQueries({ queryKey: ['servers'] })
    },
    onError: (err) => toast.error(err),
  })

  const remove = useMutation({
    mutationFn: (profile) => del(`/profiles/${profile.id}`),
    onSuccess: (_data, profile) => {
      toast.success(`Profile “${profile.name}” deleted.`)
      setPendingDelete(null)
      queryClient.invalidateQueries({ queryKey: ['profiles'] })
    },
    onError: (err) => toast.error(err),
  })

  return (
    <>
      <PageHead
        title="Profiles"
        description="Saved server configurations. Those with autostart are started again when the box boots."
      >
        <button className="btn btn-primary" type="button" onClick={() => setEditing(EMPTY_PROFILE)}>
          Create profile
        </button>
      </PageHead>

      <QueryState
        query={profiles}
        isEmpty={(data) => (data.profiles ?? []).length === 0}
        empty="No profiles yet. Use “Create profile” to save a model, image, port and every start option."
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
                  <th>Autostart</th>
                  <th className="actions" aria-label="Actions" />
                </tr>
              </thead>
              <tbody>
                {data.profiles.map((profile) => (
                  <tr key={profile.id}>
                    <td>
                      <div className="row">
                        <strong>{profile.name}</strong>
                        {profile.engine === 'loom' ? <span className="badge badge-info">Loom</span> : null}
                      </div>
                    </td>
                    <td className="small mono">
                      <span className="cell-path" title={profile.modelPath}>
                        {profile.modelPath}
                      </span>
                      {profile.mmprojPath ? (
                        <span className="cell-path faint" title={profile.mmprojPath}>
                          + {profile.mmprojPath}
                        </span>
                      ) : null}
                    </td>
                    <td className="small">{shortImage(profile.image)}</td>
                    <td className="num">{profile.port}</td>
                    <td>
                      {profile.autostart ? (
                        <span className="badge badge-ok">On</span>
                      ) : (
                        <span className="badge">Off</span>
                      )}
                    </td>
                    <td className="actions">
                      <div className="row-end">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={launch.isPending}
                          onClick={() => launch.mutate(profile.id)}
                        >
                          {launch.isPending && launch.variables === profile.id ? 'Starting…' : 'Start'}
                        </button>
                        <button type="button" className="btn btn-sm" onClick={() => setEditing(profile)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => setPendingDelete(profile)}
                        >
                          Delete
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

      {editing ? (
        <ProfileDialog
          profile={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null)
            queryClient.invalidateQueries({ queryKey: ['profiles'] })
          }}
        />
      ) : null}

      {pendingDelete ? (
        <ConfirmDialog
          title="Delete profile"
          danger
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={remove.isPending}
          message={`Profile “${pendingDelete.name}” is deleted. A server already running from it keeps running.`}
          onConfirm={() => remove.mutate(pendingDelete)}
          onClose={() => setPendingDelete(null)}
        />
      ) : null}
    </>
  )
}
