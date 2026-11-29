import type { Storage } from "../storage/storage.js"
import type { MemoryType } from "../types.js"
import { sharingBlock } from "./promotion.js"
import { normalizeProjectDir, projectNamespace, projectSlug, scopeForType } from "./scope.js"

/** Memory types that may leave session scope. */
const DURABLE_TYPES: MemoryType[] = ["decision", "preference", "instruction"]

export interface MigrateOptions {
  dryRun?: boolean
}

export interface PromotedMemory {
  id: string
  type: string
  from: string
  to: string
  content: string
}

export interface SkippedMemory {
  id: string
  type: string
  reason: string
  content: string
}

export interface MigrateReport {
  dryRun: boolean
  /** sessions that could be attributed to a project */
  attributedSessions: number
  /** durable memories moved into a shared scope */
  promoted: PromotedMemory[]
  /** durable memories merged into an existing memory of the target scope */
  merged: PromotedMemory[]
  /** durable memories left in session scope, with the reason */
  skipped: SkippedMemory[]
  /** project namespaces rewritten (separators normalized, slugs resolved) */
  namespaces: Array<{ from: string; to: string; count: number }>
}

/**
 * Re-scopes the memories written before the scope routing rules existed.
 *
 * Before 1.1.0 every auto-extracted memory - including decisions and
 * preferences - was written to the session namespace, where no later session
 * could find it. This migration moves the ones that are safe to share:
 *
 * - the statement must be complete (the same gate the extractors use), so
 *   fragments like "改为复制 |" stay where they are instead of polluting a
 *   scope every future session reads
 * - the session must be attributable to a project, which requires the
 *   projectDir recorded on its episodes
 * - if the target scope already holds the same content, the session copy is
 *   superseded by it rather than duplicated
 *
 * It is idempotent and never deletes anything.
 */
export class MigrateService {
  constructor(private readonly storage: Storage) {}

  run(opts: MigrateOptions = {}): MigrateReport {
    const dryRun = opts.dryRun ?? false
    const report: MigrateReport = {
      dryRun,
      attributedSessions: 0,
      promoted: [],
      merged: [],
      skipped: [],
      namespaces: [],
    }

    const projectBySession = new Map<string, string>()
    for (const { sessionId, projectDir } of this.storage.sessionProjectMap()) {
      projectBySession.set(sessionId, normalizeProjectDir(projectDir))
    }
    report.attributedSessions = projectBySession.size

    // project folder name -> the project it belongs to. Resolves legacy
    // "project:my-repo" namespaces, which no normalized path would match.
    const projectBySlug = new Map<string, string[]>()
    for (const dir of projectBySession.values()) {
      const slug = projectSlug(dir)
      if (!slug) continue
      projectBySlug.set(slug, [...(projectBySlug.get(slug) ?? []), dir])
    }

    const memories = this.storage.listMemories({ limit: 1_000_000 })

    // -- pass 1: normalize project namespaces ------------------------------
    const namespaceMoves = new Map<string, string>()
    for (const memory of memories) {
      if (!memory.namespace.startsWith("project:")) continue
      const suffix = memory.namespace.slice("project:".length)
      let target: string | null = null
      if (suffix.includes("\\") || suffix.includes("//")) {
        target = projectNamespace(suffix)
      } else if (!suffix.includes("/")) {
        // slug-style namespace: resolve it when exactly one known project
        // has that folder name
        const candidates = [...new Set(projectBySlug.get(suffix) ?? [])]
        if (candidates.length === 1) target = projectNamespace(candidates[0]!)
      }
      if (!target || target === memory.namespace) continue
      const current = namespaceMoves.get(memory.namespace)
      if (current === undefined) namespaceMoves.set(memory.namespace, target)
      else if (current !== target) namespaceMoves.delete(memory.namespace)
    }
    for (const [from, to] of namespaceMoves) {
      const count = memories.filter((m) => m.namespace === from).length
      report.namespaces.push({ from, to, count })
      if (!dryRun) {
        for (const memory of memories.filter((m) => m.namespace === from)) {
          this.storage.moveMemoryToNamespace(memory.id, to)
        }
      }
    }

    // -- pass 2: promote durable session memories --------------------------
    for (const memory of memories) {
      if (!memory.namespace.startsWith("session:")) continue
      if (!DURABLE_TYPES.includes(memory.type)) continue

      // provenance and completeness: only what the user said, and only when
      // it is a complete statement, may become a durable memory
      const blocked = sharingBlock(this.storage, memory)
      if (blocked) {
        report.skipped.push({
          id: memory.id,
          type: memory.type,
          reason: blocked,
          content: memory.content.slice(0, 120),
        })
        continue
      }

      const sessionId = memory.namespace.slice("session:".length)
      const projectDir = projectBySession.get(sessionId)
      if (!projectDir) {
        report.skipped.push({
          id: memory.id,
          type: memory.type,
          reason: "no-project-attribution",
          content: memory.content.slice(0, 120),
        })
        continue
      }

      const scope = scopeForType(memory.type)
      const target = scope === "global" ? "global" : projectNamespace(projectDir)

      const existing = this.storage.findMemoryByHash(target, memory.contentHash)
      if (existing && !existing.supersededBy) {
        report.merged.push({
          id: memory.id,
          type: memory.type,
          from: memory.namespace,
          to: target,
          content: memory.content.slice(0, 120),
        })
        if (!dryRun) this.storage.supersede(memory.id, existing.id)
        continue
      }

      report.promoted.push({
        id: memory.id,
        type: memory.type,
        from: memory.namespace,
        to: target,
        content: memory.content.slice(0, 120),
      })
      if (!dryRun) this.storage.moveMemoryToNamespace(memory.id, target)
    }

    return report
  }
}
