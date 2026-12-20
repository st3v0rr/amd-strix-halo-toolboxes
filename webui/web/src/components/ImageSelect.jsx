import { useQuery } from '@tanstack/react-query'

import { get } from '../api/client.js'
import { IMAGE_REPO } from '../../../shared/constants.js'

/** Shown until the catalog has loaded, or if it cannot be loaded at all. */
const FALLBACK_TAGS = {
  llama: ['vulkan-radv', 'rocm-10.0', 'rocm-10.2', 'rocm-10.0-strix-llama'],
  loom: ['loom'],
}
const fallback = (kind) => (FALLBACK_TAGS[kind] ?? []).map((tag) => ({ tag, ref: `${IMAGE_REPO}:${tag}` }))

/**
 * Pick a server image of one kind from the server's catalog: `llama` for
 * llama-server, `loom` for Loom.
 *
 * The catalog comes from the `Dockerfile.<tag>` files in the checkout, the
 * same list the Images page shows, so a new backend appears here after an app
 * update without a change to this file. A hard-coded list here used to fall
 * behind it. The media API shares the repository but serves no LLM, so it is
 * never offered.
 *
 * A value that is not in the catalog (a server on a retired tag such as
 * rocm-10.1) stays selectable, so opening an existing server does not swap its
 * image behind the user's back.
 *
 * @param {object} props
 * @param {string} props.id
 * @param {string} props.value full image reference
 * @param {(e: import('react').ChangeEvent<HTMLSelectElement>) => void} props.onChange
 * @param {'llama'|'loom'} [props.kind]
 */
export function ImageSelect({ id, value, onChange, kind = 'llama' }) {
  const images = useQuery({ queryKey: ['images'], queryFn: () => get('/images') })

  const fromCatalog = (images.data?.images ?? []).filter((image) => image.kind === kind)
  const options = fromCatalog.length ? fromCatalog : fallback(kind)
  const known = options.some((image) => image.ref === value)

  return (
    <select id={id} value={value} onChange={onChange}>
      {!known && value ? <option value={value}>{value.replace(`${IMAGE_REPO}:`, '')} (nicht mehr gebaut)</option> : null}
      {options.map((image) => (
        <option key={image.ref} value={image.ref}>
          {image.tag}
          {image.installed === false ? ' (noch nicht geladen)' : ''}
        </option>
      ))}
    </select>
  )
}
