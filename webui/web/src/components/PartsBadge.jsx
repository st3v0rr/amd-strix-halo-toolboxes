import { plural } from './format.js'

/**
 * A GGUF's parts, worded the same everywhere: "1" for a single file, "3 parts"
 * for a complete multi-file model, and a warning badge "2/3 parts" while one
 * is incomplete. Takes a group as the model scan and the Hugging Face file
 * list both report it (`shardCount`, `expectedShards`, `complete`).
 */
export function PartsBadge({ group, single = '1' }) {
  if (!(group.expectedShards > 1)) return single ? <span className="faint">{single}</span> : null
  return group.complete ? (
    <span className="faint">{plural(group.expectedShards, 'part')}</span>
  ) : (
    <span className="badge badge-warn">
      {group.shardCount}/{group.expectedShards} parts
    </span>
  )
}
