import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'

import { post } from '../../api/client.js'
import { useToast } from '../../components/Toast.jsx'

/** What the success toast calls each kind. */
const KIND_LABEL = {
  server: 'Server',
  rpc: 'RPC worker',
  media: 'Media API',
}

/**
 * The start every start dialog sends: POST /servers, a toast in one form, the
 * server list refreshed, and a name clash turned into a question instead of an
 * error — the dialog stays open and offers to replace the container.
 *
 * @param {object} options
 * @param {'server'|'rpc'|'media'} options.kind
 * @param {() => void} options.onClose closes the dialog once the start worked
 * @param {unknown[][]} [options.invalidate] further query keys to refresh
 */
export function useStartServer({ kind, onClose, invalidate = [] }) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const [conflictName, setConflictName] = useState(null)
  const [replace, setReplace] = useState(false)

  const start = useMutation({
    mutationFn: (body) => post('/servers', body),
    onSuccess: (result) => {
      toast.success(`${KIND_LABEL[kind]} “${result.name}” started.`)
      for (const key of [['servers'], ...invalidate]) queryClient.invalidateQueries({ queryKey: key })
      onClose()
    },
    onError: (err) => {
      if (err.code === 'conflict' && err.details?.existing) setConflictName(err.details.existing)
      else toast.error(err)
    },
  })

  return {
    start,
    conflictName,
    /** Any edit makes an earlier clash stale. */
    clearConflict: () => setConflictName(null),
    replace,
    setReplace,
  }
}

/** An input's value in the type the form keeps: boolean, number or string. */
export function inputValue(e) {
  if (e.target.type === 'checkbox') return e.target.checked
  if (e.target.type === 'number') return Number(e.target.value)
  return e.target.value
}
