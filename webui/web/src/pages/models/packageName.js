/**
 * The directory name a Loom package gets by default, from the name of what it
 * is made of: a loom-fun repository ("loom-fun/Qwen4-8B-loom") or the folder
 * of one's own GGUF ("Qwen4-8B-abliterated-GGUF"). The "-loom" or "-GGUF"
 * suffix goes, and anything the server would refuse becomes a hyphen.
 */
export function defaultPackageName(name) {
  return String(name ?? '')
    .replace(/-(loom|gguf)$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '-')
}
