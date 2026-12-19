import type { Storage } from "../storage/storage.js"
import type { Memory } from "../types.js"
import { isExpired } from "./expiry.js"
import { episodeRole } from "./extractors.js"
import { statementIssue } from "./statement.js"

/**
 * `geoplana doctor --scan`: re-runs the current quality rules over the
 * memories already in the store (root-cause fix 2026-12-19).
 *
 * The gates in statement.ts / capture-service.ts only guard NEW writes. A
 * real store showed what that leaves behind: the noise (fragments, pointer
 * memories, error false positives) was all captured the same day the gates
 * landed, hours before the commit, and nothing ever re-scanned the
 * existing rows. This scan is the report that makes that backlog visible
 * again - report only, it never deletes: no data may ever be lost.
 */
export type ScanIssue =
  /** too short to carry meaning on its own */
  | "fragment"
  /** compaction pointer - the episode archive already holds the content */
  | "pointer"
  /** shared-scope memory that is not a complete statement */
  | "statement-issue"
  /** shared-scope memory whose source episode recorded no user voice */
  | "no-role"
  /** cites a git hash; a history rewrite may have orphaned it (verify by hand) */
  | "commit-hash"
  /** metadata.validUntil has passed - already skipped at recall */
  | "expired"
  /** carries an absolute date: a time-point claim to verify against reality */
  | "time-point"
  /** same content hash in the same namespace (restatement not superseded) */
  | "duplicate"

export interface ScanFinding {
  id: string
  type: string
  issue: ScanIssue
  content: string
}

export interface ScanReport {
  scanned: number
  byIssue: Record<ScanIssue, number>
  findings: ScanFinding[]
}

/** below this many characters a memory cannot state a self-contained fact */
const FRAGMENT_MIN_CHARS = 40
/** the compaction pointer template (1.3.1 turned extraction off for it) */
const POINTER_MARKER = "Full transcript archived"
/** an annotated hash reference is already honest about the rewrite */
const HASH_ANNOTATION =
  /originally cited|no longer exist|lost to the history|history rewrite|pre-scrub|destroyed/i
const COMMIT_WORD = /\bcommits?\b/i
const SHORT_HASH = /\b[0-9a-f]{7,40}\b/
const ABSOLUTE_DATE = /\b20\d{2}-\d{2}-\d{2}\b/

function isSharedNamespace(namespace: string): boolean {
  return namespace === "global" || namespace.startsWith("project:")
}

function snippet(content: string): string {
  return content.replace(/\s+/g, " ").slice(0, 160)
}

/**
 * Scan every active memory against the current quality rules. Read-only:
 * the report is data for a human (or the agent, on instruction) to act on.
 */
export function scanMemories(storage: Storage): ScanReport {
  const memories = storage.listMemories({ limit: 1_000_000, includeSuperseded: false })
  const findings: ScanFinding[] = []

  // duplicates are a group property: hash first, then flag every member
  const byHash = new Map<string, Memory[]>()
  for (const m of memories) {
    const key = `${m.namespace}|${m.contentHash}`
    byHash.set(key, [...(byHash.get(key) ?? []), m])
  }
  const duplicated = new Set<string>()
  for (const group of byHash.values()) {
    if (group.length > 1) for (const m of group) duplicated.add(m.id)
  }

  const add = (m: Memory, issue: ScanIssue) => {
    findings.push({ id: m.id, type: m.type, issue, content: snippet(m.content) })
  }

  for (const m of memories) {
    const text = m.content.trim()
    if (text.length < FRAGMENT_MIN_CHARS) add(m, "fragment")
    if (m.content.includes(POINTER_MARKER)) add(m, "pointer")

    const shared = isSharedNamespace(m.namespace)
    if (shared && statementIssue(m.content)) add(m, "statement-issue")
    if (shared && m.sourceEpisodeId) {
      const source = storage.getEpisode(m.sourceEpisodeId)
      // a shared memory with no source episode was saved by hand - that is
      // explicit human authority, not something to second-guess here
      if (source && episodeRole(source) !== "user") add(m, "no-role")
    }

    if (
      COMMIT_WORD.test(m.content) &&
      SHORT_HASH.test(m.content) &&
      !HASH_ANNOTATION.test(m.content)
    ) {
      add(m, "commit-hash")
    }
    if (isExpired(m)) add(m, "expired")
    if (ABSOLUTE_DATE.test(m.content)) add(m, "time-point")
    if (duplicated.has(m.id)) add(m, "duplicate")
  }

  const byIssue: Record<ScanIssue, number> = {
    fragment: 0,
    pointer: 0,
    "statement-issue": 0,
    "no-role": 0,
    "commit-hash": 0,
    expired: 0,
    "time-point": 0,
    duplicate: 0,
  }
  for (const f of findings) byIssue[f.issue] += 1
  findings.sort((a, b) => a.issue.localeCompare(b.issue) || a.id.localeCompare(b.id))

  return { scanned: memories.length, byIssue, findings }
}
