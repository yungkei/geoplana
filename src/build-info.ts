import { createHash } from "node:crypto"
import { type Dirent, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { APP_VERSION } from "./version.js"

/**
 * Fingerprint of the installed build.
 *
 * The MCP server is a long-lived stdio process: it keeps serving the code it
 * was started with, so an upgrade leaves the running server on the old build
 * until its host restarts it. A fingerprint of the files on disk changes with
 * every rebuild and is therefore usable as a reload marker - stamping it into
 * the host config makes the host notice the change and restart the server,
 * which is the only way to get a running server onto the new code.
 */
export function computeBuildFingerprint(root: string): string {
  const hash = createHash("sha256")
  hash.update(APP_VERSION)
  for (const file of collectFiles(join(root, "dist")).sort()) {
    hash.update(file)
    hash.update(readFileSync(join(root, "dist", file)))
  }
  return `${APP_VERSION}-${hash.digest("hex").slice(0, 12)}`
}

/** Every file below `dir`, as paths relative to `dir` (empty when absent). */
function collectFiles(dir: string, prefix = ""): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) files.push(...collectFiles(join(dir, entry.name), rel))
    else if (entry.isFile()) files.push(rel)
  }
  return files
}

/** Root of the installed package (the directory that holds package.json). */
export function packageRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..")
}

let cached: string | undefined

/**
 * Fingerprint of the build currently on disk. Memoized: the files cannot
 * change within one process run.
 */
export function buildFingerprint(): string {
  cached ??= computeBuildFingerprint(packageRoot())
  return cached
}
