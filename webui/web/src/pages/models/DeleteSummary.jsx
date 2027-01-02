import { formatBytes, plural } from '../../components/format.js'

/**
 * The message of every delete dialog on the model pages: the name in bold,
 * how many files and how much, and that it is final. Anything specific to
 * one page (a server in the way, files that stay) goes in as children.
 *
 * @param {object} props
 * @param {import('react').ReactNode} props.name
 * @param {number} [props.files] number of files, left out when unknown
 * @param {number} [props.bytes] size, left out when unknown
 */
export function DeleteSummary({ name, files, bytes, children }) {
  const facts = [
    files != null ? plural(files, 'file') : null,
    bytes != null ? formatBytes(bytes) : null,
  ].filter(Boolean)
  return (
    <div className="stack-sm">
      <p>
        <strong>{name}</strong>
        {facts.length ? ` — ${facts.join(', ')}` : ''}. This cannot be undone.
      </p>
      {children}
    </div>
  )
}
