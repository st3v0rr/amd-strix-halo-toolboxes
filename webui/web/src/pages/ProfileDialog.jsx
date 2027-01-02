import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'

import { post, put } from '../api/client.js'
import { Modal } from '../components/Modal.jsx'
import { useToast } from '../components/Toast.jsx'
import { CheckboxField } from '../components/ui.jsx'
import { ServerFields } from './servers/ServerFields.jsx'
import {
  EMPTY_SERVER_FORM,
  profileBody,
  rpcPeersOf,
  serverForm,
  serverFormErrors,
  serverFormReady,
} from './servers/serverForm.js'

/** A blank profile, and the shape every field in the dialog expects to exist. */
export const EMPTY_PROFILE = {
  ...EMPTY_SERVER_FORM,
  rpcPeers: [],
  autostart: false,
}

/**
 * Create or edit a profile, with the same fields as "Start server".
 *
 * Lives in its own module because two pages open it: the profile list, and the
 * server detail page, which prefills it from a running container.
 *
 * @param {object} props
 * @param {object} props.profile the profile to edit; without an `id` this
 *   creates a new one, which is also how a prefilled draft arrives
 * @param {string} [props.title] the label of the button that opened it, when
 *   that is not "Create profile" / "Edit profile"
 */
export function ProfileDialog({ profile, onClose, onSaved, title }) {
  const toast = useToast()
  const isNew = !profile.id
  const [form, setForm] = useState(() =>
    // A name that arrives with the profile (an edit, a draft) is kept; a blank
    // one follows the chosen model.
    serverForm({ ...profile, nameTouched: Boolean(profile.name) }),
  )
  const [autostart, setAutostart] = useState(Boolean(profile.autostart))
  const errors = serverFormErrors(form)
  const ready = serverFormReady(form)

  const save = useMutation({
    mutationFn: (body) => (isNew ? post('/profiles', body) : put(`/profiles/${profile.id}`, body)),
    onSuccess: (result) => {
      const name = result?.profile?.name ?? form.name
      toast.success(isNew ? `Profile “${name}” created.` : `Profile “${name}” saved.`)
      onSaved()
    },
    onError: (err) => toast.error(err),
  })

  function submit(event) {
    event.preventDefault()
    if (!ready) return
    save.mutate(profileBody(form, autostart))
  }

  return (
    <Modal
      title={title ?? (isNew ? 'Create profile' : 'Edit profile')}
      wide
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose} disabled={save.isPending}>
            Cancel
          </button>
          <button
            type="submit"
            form="profile-form"
            className="btn btn-primary"
            disabled={save.isPending || !ready}
          >
            {save.isPending ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <form id="profile-form" className="stack" onSubmit={submit}>
        {isNew ? null : (
          <p className="small muted">
            Changes apply the next time “{profile.name}” is started from this profile.
          </p>
        )}
        <ServerFields
          form={form}
          onChange={(patch) => setForm((f) => ({ ...f, ...patch }))}
          errors={errors}
          nameHint="Also the name of the server it starts."
          apiKeyPlaceholder={isNew ? 'Leave empty for a random key' : 'Leave empty to keep it'}
        />
        <CheckboxField
          label="Start automatically when the box boots"
          hint={
            form.engine !== 'loom' && rpcPeersOf(form).peers.length
              ? 'The RPC workers on the nodes have to be running by then.'
              : undefined
          }
          checked={autostart}
          onChange={setAutostart}
        />
      </form>
    </Modal>
  )
}
