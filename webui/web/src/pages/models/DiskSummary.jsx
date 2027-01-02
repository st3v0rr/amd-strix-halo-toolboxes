import { formatBytes } from '../../components/format.js'

/**
 * The one line under the page head of every model page: free space on the
 * disk holding the tree, then what is in it — "X of Y free · 3 models, Z in
 * total". `prefix` goes in front (the media page says where it checked).
 *
 * @param {object} props
 * @param {{freeBytes?: number, totalBytes?: number}} [props.disk]
 * @param {string} [props.entries] already counted, e.g. plural(3, "model")
 * @param {number} [props.totalBytes] size of all entries together
 * @param {import('react').ReactNode} [props.prefix]
 */
export function DiskSummary({ disk, entries, totalBytes, prefix }) {
  const parts = []
  if (prefix) parts.push(prefix)
  if (disk?.freeBytes != null) {
    parts.push(`${formatBytes(disk.freeBytes)} of ${formatBytes(disk.totalBytes)} free`)
  }
  if (entries) {
    parts.push(totalBytes != null ? `${entries}, ${formatBytes(totalBytes)} in total` : entries)
  }
  if (parts.length === 0) return null
  return (
    <p className="small faint">
      {parts.map((part, i) => (
        <span key={i}>
          {i > 0 ? ' · ' : null}
          {part}
        </span>
      ))}
    </p>
  )
}
