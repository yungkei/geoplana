import type { MemoryType } from "../types.js"

/**
 * Memory scope model.
 *
 *   global  - shared by every project and session (hard rules about how to work)
 *   project - shared by every session of one project (decisions, preferences)
 *   session - visible only inside the session that produced it (activity log)
 *
 * Auto-extraction routes by durability: what should outlive the conversation
 * is written to a shared scope, what belongs to the conversation stays in the
 * session.
 *
 * Session scope is deliberately NOT shared. It holds the activity log -
 * commands run, files changed, compaction snapshots - and every later session
 * would have to sift through it inside a 3-slot recall budget. Project scope
 * is the unit of sharing: it is already visible to every session of that
 * repository, and it cannot leak into an unrelated one.
 */
export type Scope = "global" | "project" | "session"

/**
 * The kind of a namespace, without exposing the raw (path-bearing) name.
 * A namespace kind is safe to log and to aggregate over: "other" covers
 * hand-written namespaces that follow none of the routing rules.
 */
export type NamespaceKind = "global" | "project" | "session" | "other"

export function namespaceKind(namespace: string): NamespaceKind {
  if (namespace === "global") return "global"
  if (namespace.startsWith("project:")) return "project"
  if (namespace.startsWith("session:")) return "session"
  return "other"
}

/**
 * Canonical form of a project directory: forward slashes, no trailing slash.
 *
 * The same project reaches geoplana with different separators depending on
 * the agent and the platform ("D:\\repo" vs "D:/repo"), and every variant
 * would otherwise become its own namespace. Case is preserved: on Windows it
 * is cosmetic, on Linux it is significant.
 */
export function normalizeProjectDir(dir: string): string {
  let out = dir.trim().replace(/\\/g, "/")
  out = out.replace(/\/{2,}/g, "/")
  if (out.length > 1) out = out.replace(/\/+$/, "")
  return out
}

/** The namespace a project's memories live in. */
export function projectNamespace(dir: string): string {
  return `project:${normalizeProjectDir(dir)}`
}

/** Last path segment of a project directory (the folder name). */
export function projectSlug(dir: string): string | null {
  const normalized = normalizeProjectDir(dir)
  if (!normalized) return null
  const parts = normalized.split("/")
  const last = parts[parts.length - 1]
  return last && last !== "." && last !== ".." ? last : null
}

/**
 * Which scope a memory type belongs to.
 *
 * - decision / preference: about this project -> shared by its sessions
 * - instruction: about how to work -> shared by every project
 * - fact / error / context: about this conversation -> session only
 */
export function scopeForType(type: MemoryType): Scope {
  switch (type) {
    case "decision":
    case "preference":
      return "project"
    case "instruction":
      return "global"
    default:
      return "session"
  }
}

/** The project directory recorded on an episode or memory, if any. */
export function projectDirOf(metadata: Record<string, unknown>): string | undefined {
  const value = metadata.projectDir
  if (typeof value !== "string" || !value.trim()) return undefined
  return normalizeProjectDir(value)
}

/** The namespaces a session reads from: global + project + this session. */
export function recallNamespaces(projectDir?: string, sessionId?: string): string[] {
  const ns = ["global"]
  if (projectDir) ns.push(projectNamespace(projectDir))
  if (sessionId) ns.push(`session:${sessionId}`)
  return ns
}
