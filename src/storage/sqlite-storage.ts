import { gunzipSync } from "node:zlib"
import type Database from "better-sqlite3"
import type { Episode, EpisodeKind, Memory, MemoryType, UpdateMemoryInput } from "../types.js"
import { schemaVersion } from "./migrations.js"

// ---------------------------------------------------------------------------
// Row mapping
// ---------------------------------------------------------------------------

interface MemoryRow {
  id: string
  namespace: string
  type: string
  content: string
  summary: string | null
  tags: string
  metadata: string
  importance: number
  pinned: number
  superseded_by: string | null
  source_episode_id: string | null
  content_hash: string
  access_count: number
  created_at: number
  updated_at: number
  last_accessed_at: number | null
}

interface EpisodeRow {
  id: string
  namespace: string
  session_id: string | null
  kind: string
  content: string | Buffer
  metadata: string
  content_hash: string
  created_at: number
  compressed: number
  digest: string | null
}

function rowToMemory(row: MemoryRow): Memory {
  return {
    id: row.id,
    namespace: row.namespace,
    type: row.type as MemoryType,
    content: row.content,
    summary: row.summary,
    tags: JSON.parse(row.tags) as string[],
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    importance: row.importance,
    pinned: row.pinned === 1,
    supersededBy: row.superseded_by,
    sourceEpisodeId: row.source_episode_id,
    contentHash: row.content_hash,
    accessCount: row.access_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at,
  }
}

function rowToEpisode(row: EpisodeRow): Episode {
  const compressed = row.compressed === 1
  let content: string
  if (compressed) {
    const buf = Buffer.isBuffer(row.content)
      ? row.content
      : Buffer.from(row.content as string, "utf8")
    content = gunzipSync(buf).toString("utf8")
  } else {
    content = row.content as string
  }
  return {
    id: row.id,
    namespace: row.namespace,
    sessionId: row.session_id,
    kind: row.kind as EpisodeKind,
    content,
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
    contentHash: row.content_hash,
    createdAt: row.created_at,
    compressed,
    digest: row.digest,
  }
}

// ---------------------------------------------------------------------------
// FTS query building (tokenization shared with the search layer)
// ---------------------------------------------------------------------------

import { tokenizeQuery } from "./query-terms.js"

/**
 * Build an FTS5 query from free text.
 * ASCII terms are quoted phrases; CJK terms are expanded into sliding
 * 3-char grams joined with OR, because the trigram tokenizer matches
 * exact substrings (a long CJK sentence as one term would never match).
 *
 * The returned short/bigram terms are the ones the trigram index cannot
 * express; they are matched through the supplementary LIKE branch.
 */
function buildFtsQuery(query: string): {
  fts: string
  shortTokens: string[]
  bigramTokens: string[]
} {
  const { ftsTokens, shortTokens, bigramTokens } = tokenizeQuery(query)
  const fts = ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ")
  return { fts, shortTokens, bigramTokens }
}

function likeClauses(column: string, terms: string[]): { sql: string; params: string[] } {
  if (terms.length === 0) return { sql: "", params: [] }
  const sql = terms.map(() => `${column} LIKE ?`).join(" AND ")
  return { sql, params: terms.map((t) => `%${t}%`) }
}

/**
 * Supplementary branch: any short term matching is enough evidence. Used
 * next to the FTS branch, where short terms must not veto a real match
 * (AND here would over-constrain as soon as expansion adds several terms).
 */
function likeAnyClauses(column: string, terms: string[]): { sql: string; params: string[] } {
  if (terms.length === 0) return { sql: "", params: [] }
  const sql = `(${terms.map(() => `${column} LIKE ?`).join(" OR ")})`
  return { sql, params: terms.map((t) => `%${t}%`) }
}

// ---------------------------------------------------------------------------
// Filters shared by list/search
// ---------------------------------------------------------------------------

import type {
  DecisionTimelineResult,
  EpisodeFilter,
  FlowHit,
  FlowNode,
  LearnedPairRow,
  MemoryFilter,
  MetricRow,
  MigrationRecord,
  ParamReportRow,
  ParamRow,
  ParamWrite,
  SearchRow,
  SessionFlowResult,
  Storage,
  TableCounts,
  TimelineRecall,
} from "./storage.js"

function memoryFilterSql(
  filter: MemoryFilter,
  alias = "m",
): {
  sql: string
  params: unknown[]
} {
  const clauses: string[] = []
  const params: unknown[] = []
  if (filter.namespaces && filter.namespaces.length > 0) {
    clauses.push(`${alias}.namespace IN (${filter.namespaces.map(() => "?").join(",")})`)
    params.push(...filter.namespaces)
  }
  if (filter.types && filter.types.length > 0) {
    clauses.push(`${alias}.type IN (${filter.types.map(() => "?").join(",")})`)
    params.push(...filter.types)
  }
  if (!filter.includeSuperseded) clauses.push(`${alias}.superseded_by IS NULL`)
  if (filter.pinnedOnly) clauses.push(`${alias}.pinned = 1`)
  return {
    sql: clauses.length > 0 ? ` AND ${clauses.join(" AND ")}` : "",
    params,
  }
}

// ---------------------------------------------------------------------------
// Storage (SQLite implementation of the Storage interface)
// ---------------------------------------------------------------------------

export class SqliteStorage implements Storage {
  constructor(readonly db: Database.Database) {}

  /** prepared once: the optimizer's replay hammers getAdjacentMemories */
  private adjacentPrevStmt?: Database.Statement
  private adjacentNextStmt?: Database.Statement

  close(): void {
    this.db.close()
  }

  // -- memories ------------------------------------------------------------

  insertMemory(memory: Memory): void {
    this.db
      .prepare(
        `INSERT INTO memories (
          id, namespace, type, content, summary, tags, metadata, importance,
          pinned, superseded_by, source_episode_id, content_hash,
          access_count, created_at, updated_at, last_accessed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        memory.id,
        memory.namespace,
        memory.type,
        memory.content,
        memory.summary,
        JSON.stringify(memory.tags),
        JSON.stringify(memory.metadata),
        memory.importance,
        memory.pinned ? 1 : 0,
        memory.supersededBy,
        memory.sourceEpisodeId,
        memory.contentHash,
        memory.accessCount,
        memory.createdAt,
        memory.updatedAt,
        memory.lastAccessedAt,
      )
    this.db
      .prepare(`INSERT INTO memories_fts (id, content, summary, tags) VALUES (?, ?, ?, ?)`)
      .run(memory.id, memory.content, memory.summary ?? "", memory.tags.join(" "))
  }

  getMemory(id: string): Memory | null {
    const row = this.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id) as
      | MemoryRow
      | undefined
    return row ? rowToMemory(row) : null
  }

  getAdjacentMemories(id: string): { prev: Memory | null; next: Memory | null } {
    // rowid = insertion order: for dialogue-derived stores that is the
    // conversation's own turn order (uuidv7 ids are time-ordered in
    // production, but bench corpora carry semantic ids whose lexicographic
    // order lies - "D1:10" sorts before "D1:2"). Statements are prepared
    // once: the optimizer's replay runs hundreds of searches through here.
    this.adjacentPrevStmt ??= this.db.prepare(
      `SELECT * FROM memories
        WHERE namespace = (SELECT namespace FROM memories WHERE id = ?)
          AND rowid < (SELECT rowid FROM memories WHERE id = ?)
        ORDER BY rowid DESC LIMIT 1`,
    )
    this.adjacentNextStmt ??= this.db.prepare(
      `SELECT * FROM memories
        WHERE namespace = (SELECT namespace FROM memories WHERE id = ?)
          AND rowid > (SELECT rowid FROM memories WHERE id = ?)
        ORDER BY rowid ASC LIMIT 1`,
    )
    const prev = (this.adjacentPrevStmt.get(id, id) as MemoryRow | undefined) ?? null
    const next = (this.adjacentNextStmt.get(id, id) as MemoryRow | undefined) ?? null
    return { prev: prev ? rowToMemory(prev) : null, next: next ? rowToMemory(next) : null }
  }

  setMemoryEmbedding(id: string, model: string, vector: number[]): void {
    this.db
      .prepare(`UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ?`)
      .run(Buffer.from(new Float32Array(vector).buffer), model, id)
  }

  memoryEmbeddings(input: {
    model: string
    namespaces?: string[]
    includeSuperseded?: boolean
  }): Array<{ id: string; vector: Float32Array }> {
    const clauses = ["embedding IS NOT NULL", "embedding_model = ?"]
    const params: unknown[] = [input.model]
    if (!input.includeSuperseded) clauses.push("superseded_by IS NULL")
    if (input.namespaces && input.namespaces.length > 0) {
      clauses.push(`namespace IN (${input.namespaces.map(() => "?").join(",")})`)
      params.push(...input.namespaces)
    }
    const rows = this.db
      .prepare(`SELECT id, embedding FROM memories WHERE ${clauses.join(" AND ")}`)
      .all(...params) as Array<{ id: string; embedding: Buffer }>
    return rows.map((row) => ({
      id: row.id,
      // copy into a fresh aligned buffer - better-sqlite3 blobs are not
      // guaranteed to be 4-byte aligned for a Float32Array view
      vector: new Float32Array(new Uint8Array(row.embedding).buffer),
    }))
  }

  memoriesMissingEmbeddings(model: string, limit: number): Memory[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
          WHERE superseded_by IS NULL AND (embedding IS NULL OR embedding_model != ?)
          ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(model, limit) as MemoryRow[]
    return rows.map(rowToMemory)
  }

  decisionTimeline(input: {
    sinceMs: number
    limit: number
    includeSuperseded: boolean
    type?: string
  }): DecisionTimelineResult {
    // decisions newest-first inside the window; superseded rows join only
    // on request (they are marked in the output by the caller)
    const rows = this.db
      .prepare(
        `SELECT * FROM memories
          WHERE type = ? AND created_at >= ?
            ${input.includeSuperseded ? "" : "AND superseded_by IS NULL"}
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(input.type ?? "decision", input.sinceMs, input.limit) as MemoryRow[]
    const decisions = rows.map(rowToMemory)
    if (decisions.length === 0) return { decisions: [], compressedSkipped: 0 }

    const entries = decisions.map((memory) => ({ memory, recalls: [] as TimelineRecall[] }))
    const byId = new Map(entries.map((entry) => [entry.memory.id, entry]))
    const RECALL_CAP = 10
    let compressedSkipped = 0
    // raw row scan, NOT listEpisodes: rowToEpisode gunzips warm-tier rows,
    // and the timeline skips compressed query logs anyway - they must not
    // be decompressed just to be discarded. Oldest-first so each decision
    // keeps its earliest recalls and the per-decision cap is
    // deterministic; window-bounded (the query log is pruned with the
    // hot window, so this never walks the whole archive).
    const episodeRows = this.db
      .prepare(
        `SELECT content, metadata, created_at, compressed FROM episodes
          WHERE kind = 'query' AND created_at >= ?
          ORDER BY created_at ASC, rowid ASC LIMIT 100000`,
      )
      .all(input.sinceMs) as Array<{
      content: string
      metadata: string
      created_at: number
      compressed: number
    }>
    for (const row of episodeRows) {
      if (row.compressed === 1) {
        compressedSkipped++
        continue
      }
      const metadata = JSON.parse(row.metadata) as Record<string, unknown>
      const hits = metadata.hits
      if (!Array.isArray(hits)) continue
      const ranked = hits
        .filter((hit): hit is Record<string, unknown> => typeof hit === "object" && hit !== null)
        .sort((a, b) => ((a.rank as number) ?? 0) - ((b.rank as number) ?? 0))
      for (const hit of ranked) {
        const entry = typeof hit.id === "string" ? byId.get(hit.id) : undefined
        if (!entry || entry.recalls.length >= RECALL_CAP) continue
        const outcome: TimelineRecall["outcome"] =
          hit.useful === true
            ? "useful"
            : hit.useless === true
              ? "useless"
              : hit.used === true
                ? "used"
                : "unlabeled"
        entry.recalls.push({
          at: row.created_at,
          query: row.content,
          rank: typeof hit.rank === "number" ? hit.rank : 0,
          branch: typeof hit.branch === "string" ? hit.branch : "fts",
          outcome,
        })
      }
    }
    return { decisions: entries, compressedSkipped }
  }

  recallContinuity(input: { sinceMs: number }): {
    sessions: number
    projects: number
    snapshots: number
  } {
    const sessions = new Set<string>()
    const projects = new Set<string>()
    const rows = this.db
      .prepare(
        `SELECT session_id, namespace, metadata FROM episodes
          WHERE kind = 'query' AND created_at >= ?`,
      )
      .all(input.sinceMs) as Array<{
      session_id: string | null
      namespace: string
      metadata: string
    }>
    for (const row of rows) {
      if (row.session_id) sessions.add(row.session_id)
      const namespaces = [row.namespace]
      const metadata = JSON.parse(row.metadata) as { namespaces?: unknown }
      if (Array.isArray(metadata.namespaces)) {
        namespaces.push(...metadata.namespaces.filter((n): n is string => typeof n === "string"))
      }
      for (const ns of namespaces) {
        if (ns.startsWith("project:")) projects.add(ns)
      }
    }
    const snapshots = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM episodes WHERE kind = 'compaction_snapshot' AND created_at >= ?`,
      )
      .get(input.sinceMs) as { n: number }
    return { sessions: sessions.size, projects: projects.size, snapshots: snapshots.n }
  }

  provenanceValueStats(input: {
    sinceMs: number
  }): Record<
    string,
    { memories: number; recalled: number; recalls: number; useful: number; useless: number }
  > {
    const provenanceOf = new Map<string, string>()
    const memoryRows = this.db
      .prepare(`SELECT id, metadata FROM memories WHERE superseded_by IS NULL`)
      .all() as Array<{ id: string; metadata: string }>
    for (const row of memoryRows) {
      const metadata = JSON.parse(row.metadata) as { provenance?: unknown }
      provenanceOf.set(
        row.id,
        typeof metadata.provenance === "string" ? metadata.provenance : "user_stated",
      )
    }
    const stats: Record<
      string,
      { memories: number; recalled: number; recalls: number; useful: number; useless: number }
    > = {}
    const bucket = (provenance: string) => {
      stats[provenance] ??= { memories: 0, recalled: 0, recalls: 0, useful: 0, useless: 0 }
      return stats[provenance]!
    }
    for (const provenance of provenanceOf.values()) bucket(provenance).memories++
    const recalledIds = new Set<string>()
    const episodes = this.db
      .prepare(`SELECT metadata FROM episodes WHERE kind = 'query' AND created_at >= ?`)
      .all(input.sinceMs) as Array<{ metadata: string }>
    for (const row of episodes) {
      const metadata = JSON.parse(row.metadata) as { hits?: unknown }
      if (!Array.isArray(metadata.hits)) continue
      for (const hit of metadata.hits) {
        if (typeof hit !== "object" || hit === null) continue
        const record = hit as { id?: unknown; useful?: unknown; useless?: unknown }
        if (typeof record.id !== "string") continue
        const provenance = provenanceOf.get(record.id)
        if (!provenance) continue
        const b = bucket(provenance)
        b.recalls++
        if (record.useful === true) b.useful++
        if (record.useless === true) b.useless++
        if (!recalledIds.has(record.id)) {
          recalledIds.add(record.id)
          b.recalled++
        }
      }
    }
    return stats
  }

  sessionFlow(input: { sessionId?: string; sinceMs: number; limit?: number }): SessionFlowResult {
    if (!input.sessionId) {
      // recent sessions by activity; decisions attribute through their
      // source episode (a saved decision lives in project/global scope,
      // so the session link is the capture turn, not the namespace)
      const rows = this.db
        .prepare(
          `SELECT session_id AS id, MIN(created_at) AS startedAt, MAX(created_at) AS lastAt,
                  COUNT(*) AS events,
                  (SELECT COUNT(*) FROM memories m JOIN episodes e ON m.source_episode_id = e.id
                    WHERE e.session_id = episodes.session_id AND m.type = 'decision') AS decisions
            FROM episodes
            WHERE session_id IS NOT NULL AND created_at >= ?
            GROUP BY session_id ORDER BY lastAt DESC LIMIT ?`,
        )
        .all(input.sinceMs, input.limit ?? 20) as Array<{
        id: string
        startedAt: number
        lastAt: number
        events: number
        decisions: number
      }>
      return { mode: "sessions", sessions: rows }
    }

    const cap = input.limit ?? 200
    // newest rows capped, then reversed to chronological; compressed rows
    // are skipped without decompressing (same rule as the timeline)
    const rows = this.db
      .prepare(
        `SELECT id, kind, content, metadata, created_at, compressed FROM episodes
          WHERE session_id = ? AND created_at >= ?
          ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(input.sessionId, input.sinceMs, cap) as Array<{
      id: string
      kind: string
      content: string
      metadata: string
      created_at: number
      compressed: number
    }>
    const truncated = rows.length === cap
    let compressedSkipped = 0
    const nodes: FlowNode[] = []
    for (const row of rows.reverse()) {
      if (row.compressed === 1) {
        compressedSkipped++
        continue
      }
      if (row.kind === "query") {
        const metadata = JSON.parse(row.metadata) as Record<string, unknown>
        const rawHits = Array.isArray(metadata.hits) ? metadata.hits : []
        const hits: FlowHit[] = rawHits
          .filter((hit): hit is Record<string, unknown> => typeof hit === "object" && hit !== null)
          .map((hit) => ({
            id: typeof hit.id === "string" ? hit.id : "",
            rank: typeof hit.rank === "number" ? hit.rank : 0,
            branch: typeof hit.branch === "string" ? hit.branch : "fts",
            outcome:
              hit.useful === true
                ? "useful"
                : hit.useless === true
                  ? "useless"
                  : hit.used === true
                    ? "used"
                    : "unlabeled",
            // P2: when the outcome was written back onto this hit
            ...(typeof hit.at === "number" ? { feedbackAt: hit.at } : {}),
          }))
        nodes.push({
          kind: "recall",
          id: `e:${row.id}`,
          at: row.created_at,
          query: row.content,
          hits,
        })
      } else if (row.kind === "compaction_snapshot") {
        nodes.push({ kind: "compact", id: `e:${row.id}`, at: row.created_at })
      } else if (row.kind === "note") {
        // P2 correction notes become paired correction nodes; any other
        // note stays a plain capture
        const metadata = JSON.parse(row.metadata) as Record<string, unknown>
        if (metadata.event === "resolve" || metadata.event === "update") {
          nodes.push({
            kind: "correction",
            id: `e:${row.id}`,
            at: row.created_at,
            event: metadata.event,
            action: typeof metadata.action === "string" ? metadata.action : metadata.event,
            ids: Array.isArray(metadata.ids)
              ? metadata.ids.filter((x): x is string => typeof x === "string")
              : [],
          })
        } else {
          nodes.push({
            kind: "capture",
            id: `e:${row.id}`,
            at: row.created_at,
            text: row.content,
            episodeKind: row.kind,
          })
        }
      } else {
        nodes.push({
          kind: "capture",
          id: `e:${row.id}`,
          at: row.created_at,
          text: row.content,
          episodeKind: row.kind,
        })
      }
    }
    // decisions attributed through their capture turn
    const decisionRows = this.db
      .prepare(
        `SELECT m.* FROM memories m JOIN episodes e ON m.source_episode_id = e.id
          WHERE e.session_id = ? AND m.type = 'decision'
          ORDER BY m.created_at ASC`,
      )
      .all(input.sessionId) as MemoryRow[]
    for (const row of decisionRows.map(rowToMemory)) {
      nodes.push({
        kind: "decision",
        id: `m:${row.id}`,
        at: row.createdAt,
        text: row.content,
        sourceEpisodeId: row.sourceEpisodeId,
        supersededBy: row.supersededBy,
      })
    }
    const kindOrder: Record<FlowNode["kind"], number> = {
      capture: 0,
      recall: 1,
      decision: 2,
      compact: 3,
      correction: 4,
    }
    nodes.sort((a, b) => a.at - b.at || kindOrder[a.kind] - kindOrder[b.kind])
    return { mode: "flow", session: input.sessionId, nodes, compressedSkipped, truncated }
  }

  updateMemory(id: string, patch: UpdateMemoryInput): Memory | null {
    const existing = this.getMemory(id)
    if (!existing) return null
    const next: Memory = {
      ...existing,
      content: patch.content ?? existing.content,
      summary: patch.summary === undefined ? existing.summary : patch.summary,
      type: patch.type ?? existing.type,
      tags: patch.tags ?? existing.tags,
      metadata: patch.metadata ?? existing.metadata,
      importance: patch.importance ?? existing.importance,
      pinned: patch.pinned ?? existing.pinned,
      updatedAt: Date.now(),
    }
    this.db
      .prepare(
        `UPDATE memories SET content = ?, summary = ?, type = ?, tags = ?,
          metadata = ?, importance = ?, pinned = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        next.content,
        next.summary,
        next.type,
        JSON.stringify(next.tags),
        JSON.stringify(next.metadata),
        next.importance,
        next.pinned ? 1 : 0,
        next.updatedAt,
        id,
      )
    this.db.prepare(`DELETE FROM memories_fts WHERE id = ?`).run(id)
    this.db
      .prepare(`INSERT INTO memories_fts (id, content, summary, tags) VALUES (?, ?, ?, ?)`)
      .run(next.id, next.content, next.summary ?? "", next.tags.join(" "))
    return next
  }

  mergeMemoryMetadata(id: string, patch: Record<string, unknown>): void {
    const existing = this.getMemory(id)
    if (!existing) return
    this.db
      .prepare(`UPDATE memories SET metadata = ? WHERE id = ?`)
      .run(JSON.stringify({ ...existing.metadata, ...patch }), id)
  }

  listRecallCredits(filter: {
    pendingSessionId?: string
    cooling?: boolean
    limit: number
  }): Memory[] {
    const clauses = ["superseded_by IS NULL"]
    const params: unknown[] = []
    if (filter.cooling) {
      clauses.push("json_extract(metadata, '$.recallCredit.coolingRemaining') > 0")
    }
    if (filter.pendingSessionId) {
      clauses.push("json_extract(metadata, '$.recallCredit.pendingTurns') IS NOT NULL")
      clauses.push("json_extract(metadata, '$.recallCredit.pendingSession') = ?")
      params.push(filter.pendingSessionId)
    }
    const limit = Math.min(Math.max(1, Math.floor(filter.limit)), 500)
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params, limit) as MemoryRow[]
    return rows.map(rowToMemory)
  }

  deleteMemory(id: string): boolean {
    // clear FK references first: other memories may point here via superseded_by
    this.db.prepare(`UPDATE memories SET superseded_by = NULL WHERE superseded_by = ?`).run(id)
    const info = this.db.prepare(`DELETE FROM memories WHERE id = ?`).run(id)
    this.db.prepare(`DELETE FROM memories_fts WHERE id = ?`).run(id)
    return info.changes > 0
  }

  listMemories(filter: MemoryFilter): Memory[] {
    const { sql, params } = memoryFilterSql(filter)
    const limit = filter.limit ?? 100
    const offset = filter.offset ?? 0
    const rows = this.db
      .prepare(
        `SELECT * FROM memories m WHERE 1=1${sql}
         ORDER BY m.updated_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as MemoryRow[]
    return rows.map(rowToMemory)
  }

  findMemoryByHash(namespace: string, contentHash: string): Memory | null {
    const row = this.db
      .prepare(
        `SELECT * FROM memories WHERE namespace = ? AND content_hash = ?
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(namespace, contentHash) as MemoryRow | undefined
    return row ? rowToMemory(row) : null
  }

  supersede(oldId: string, newId: string): void {
    this.db
      .prepare(`UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ?`)
      .run(newId, Date.now(), oldId)
  }

  moveMemoryToNamespace(id: string, namespace: string): boolean {
    const info = this.db
      .prepare(`UPDATE memories SET namespace = ?, updated_at = ? WHERE id = ?`)
      .run(namespace, Date.now(), id)
    return info.changes > 0
  }

  touchMemory(id: string): void {
    this.db
      .prepare(
        `UPDATE memories SET access_count = access_count + 1,
           last_accessed_at = ? WHERE id = ?`,
      )
      .run(Date.now(), id)
  }

  bumpImportance(id: string, delta: number): void {
    this.db
      .prepare(
        `UPDATE memories SET importance = MIN(1.0, MAX(0.0, importance + ?)),
           updated_at = ? WHERE id = ?`,
      )
      .run(delta, Date.now(), id)
  }

  searchMemories(query: string, filter: MemoryFilter): SearchRow[] {
    const { fts, shortTokens, bigramTokens } = buildFtsQuery(query)
    const { sql: fsql, params: fparams } = memoryFilterSql(filter)
    const limit = filter.limit ?? 50
    const likeTerms = [...shortTokens, ...bigramTokens]

    if (fts.length > 0) {
      const rows: SearchRow[] = []
      const seen = new Set<string>()
      const ftsRows = this.db
        .prepare(
          `SELECT m.id AS id, bm25(memories_fts) AS rank
           FROM memories_fts f JOIN memories m ON m.id = f.id
           WHERE memories_fts MATCH ?${fsql}
           ORDER BY rank LIMIT ?`,
        )
        .all(fts, ...fparams, limit) as SearchRow[]
      for (const row of ftsRows) {
        rows.push(row)
        seen.add(row.id)
      }

      if (likeTerms.length > 0) {
        // Supplementary LIKE branch: the terms the trigram index cannot
        // express (a two-character Chinese word, other short terms).
        //
        // It gets its OWN budget instead of sharing the LIMIT with the FTS
        // branch: sharing it let a broad FTS pool starve the only rows
        // that can match a two-character word, which is exactly how the
        // rule "不要明文存储密钥" stayed invisible to the query
        // "写脚本的时候能不能直接用绝对路径".
        //
        // LIKE-only rows carry rank 0.0 (bm25 ranks are always negative),
        // which is how the search layer tells them apart.
        const likeLimit = Math.min(limit, Math.max(3, Math.ceil(limit / 4)))
        const like = likeAnyClauses("m.content", likeTerms)
        const likeRows = this.db
          .prepare(
            `SELECT m.id AS id, 0.0 AS rank FROM memories m
             WHERE ${like.sql}${fsql}
             ORDER BY m.importance DESC, m.updated_at DESC LIMIT ?`,
          )
          .all(...like.params, ...fparams, likeLimit) as SearchRow[]
        for (const row of likeRows) {
          if (seen.has(row.id)) continue
          rows.push(row)
          seen.add(row.id)
        }
      }
      return rows
    }

    if (shortTokens.length > 0) {
      // all terms too short for trigram: plain LIKE fallback
      const like = likeClauses("m.content", shortTokens)
      const rows = this.db
        .prepare(
          `SELECT m.id AS id, 0.0 AS rank FROM memories m
           WHERE ${like.sql}${fsql} ORDER BY m.updated_at DESC LIMIT ?`,
        )
        .all(...like.params, ...fparams, limit) as Array<{
        id: string
        rank: number
      }>
      return rows
    }

    return []
  }

  // -- episodes ------------------------------------------------------------

  insertEpisode(episode: Episode): void {
    this.db
      .prepare(
        `INSERT INTO episodes (id, namespace, session_id, kind, content, metadata, content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        episode.id,
        episode.namespace,
        episode.sessionId,
        episode.kind,
        episode.content,
        JSON.stringify(episode.metadata),
        episode.contentHash,
        episode.createdAt,
      )
    this.db
      .prepare(`INSERT INTO episodes_fts (id, content) VALUES (?, ?)`)
      .run(episode.id, episode.content)
  }

  getEpisode(id: string): Episode | null {
    const row = this.db.prepare(`SELECT * FROM episodes WHERE id = ?`).get(id) as
      | EpisodeRow
      | undefined
    return row ? rowToEpisode(row) : null
  }

  findEpisodeByHash(contentHash: string): Episode | null {
    const row = this.db
      .prepare(`SELECT * FROM episodes WHERE content_hash = ? ORDER BY created_at ASC LIMIT 1`)
      .get(contentHash) as EpisodeRow | undefined
    return row ? rowToEpisode(row) : null
  }

  updateEpisodeMetadata(id: string, patch: Record<string, unknown>): void {
    const row = this.db.prepare(`SELECT metadata FROM episodes WHERE id = ?`).get(id) as
      | { metadata: string }
      | undefined
    if (!row) return
    let current: Record<string, unknown>
    try {
      current = JSON.parse(row.metadata) as Record<string, unknown>
    } catch {
      current = {}
    }
    const merged = { ...current, ...patch }
    this.db.prepare(`UPDATE episodes SET metadata = ? WHERE id = ?`).run(JSON.stringify(merged), id)
  }

  listEpisodes(filter: EpisodeFilter): Episode[] {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter.namespaces && filter.namespaces.length > 0) {
      clauses.push(`namespace IN (${filter.namespaces.map(() => "?").join(",")})`)
      params.push(...filter.namespaces)
    }
    if (filter.sessionId) {
      clauses.push(`session_id = ?`)
      params.push(filter.sessionId)
    }
    if (filter.kind) {
      clauses.push(`kind = ?`)
      params.push(filter.kind)
    }
    if (filter.createdAfter) {
      clauses.push(`created_at >= ?`)
      params.push(filter.createdAfter)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.db
      .prepare(`SELECT * FROM episodes ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, filter.limit ?? 100) as EpisodeRow[]
    return rows.map(rowToEpisode)
  }

  sessionProjectMap(): Array<{ sessionId: string; projectDir: string }> {
    // the project directory travels in the episode metadata, so a session can
    // be attributed to a project even when its memories were written before
    // the routing rules existed
    const rows = this.db
      .prepare(
        `SELECT session_id, json_extract(metadata, '$.projectDir') AS projectDir
         FROM episodes
         WHERE session_id IS NOT NULL
           AND json_extract(metadata, '$.projectDir') IS NOT NULL
         ORDER BY created_at DESC`,
      )
      .all() as Array<{ session_id: string; projectDir: string }>
    // newest attribution wins: a session that moved between projects keeps
    // its latest project
    const map = new Map<string, string>()
    for (const row of rows) {
      if (!map.has(row.session_id)) map.set(row.session_id, row.projectDir)
    }
    return [...map].map(([sessionId, projectDir]) => ({ sessionId, projectDir }))
  }

  searchEpisodes(
    query: string,
    filter: {
      namespaces?: string[]
      limit?: number
      excludeKinds?: EpisodeKind[]
    },
  ): SearchRow[] {
    const { fts, shortTokens, bigramTokens } = buildFtsQuery(query)
    const limit = filter.limit ?? 50
    const ns =
      filter.namespaces && filter.namespaces.length > 0
        ? ` AND e.namespace IN (${filter.namespaces.map(() => "?").join(",")})`
        : ""
    const nsParams = filter.namespaces ?? []
    // excluded kinds (the query log is evidence, not content) never surface
    const kinds =
      filter.excludeKinds && filter.excludeKinds.length > 0
        ? ` AND e.kind NOT IN (${filter.excludeKinds.map(() => "?").join(",")})`
        : ""
    const kindParams = filter.excludeKinds ?? []
    const likeTerms = [...shortTokens, ...bigramTokens]

    if (fts.length > 0) {
      const rows: SearchRow[] = []
      const seen = new Set<string>()
      const ftsRows = this.db
        .prepare(
          `SELECT e.id AS id, bm25(episodes_fts) AS rank
           FROM episodes_fts f JOIN episodes e ON e.id = f.id
           WHERE episodes_fts MATCH ?${ns}${kinds}
           ORDER BY rank LIMIT ?`,
        )
        .all(fts, ...nsParams, ...kindParams, limit) as SearchRow[]
      for (const row of ftsRows) {
        rows.push(row)
        seen.add(row.id)
      }

      if (likeTerms.length > 0) {
        // same supplementary branch as searchMemories, with its own budget
        const likeLimit = Math.min(limit, Math.max(3, Math.ceil(limit / 4)))
        const like = likeAnyClauses("e.content", likeTerms)
        const likeRows = this.db
          .prepare(
            `SELECT e.id AS id, 0.0 AS rank FROM episodes e
             WHERE ${like.sql}${ns}${kinds}
             ORDER BY e.created_at DESC LIMIT ?`,
          )
          .all(...like.params, ...nsParams, ...kindParams, likeLimit) as SearchRow[]
        for (const row of likeRows) {
          if (seen.has(row.id)) continue
          rows.push(row)
          seen.add(row.id)
        }
      }
      return rows
    }
    if (shortTokens.length > 0) {
      const like = likeClauses("e.content", shortTokens)
      return this.db
        .prepare(
          `SELECT e.id AS id, 0.0 AS rank FROM episodes e
           WHERE ${like.sql}${ns}${kinds} ORDER BY e.created_at DESC LIMIT ?`,
        )
        .all(...like.params, ...nsParams, ...kindParams, limit) as Array<{
        id: string
        rank: number
      }>
    }
    return []
  }

  // -- retention lifecycle ---------------------------------------------------

  /** Hot (uncompressed) episodes older than cutoff, oldest first. */
  listHotEpisodesOlderThan(cutoffMs: number, kinds: EpisodeKind[], limit: number): Episode[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM episodes
         WHERE compressed = 0 AND created_at < ?
           AND kind IN (${kinds.map(() => "?").join(",")})
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(cutoffMs, ...kinds, limit) as EpisodeRow[]
    return rows.map(rowToEpisode)
  }

  /** Move an episode to the warm tier: gzipped content, FTS row removed. */
  markEpisodeCompressed(id: string, blob: Buffer, digest: string): void {
    this.db
      .prepare(`UPDATE episodes SET content = ?, compressed = 1, digest = ? WHERE id = ?`)
      .run(blob, digest, id)
    this.db.prepare(`DELETE FROM episodes_fts WHERE id = ?`).run(id)
  }

  /** Warm (compressed) episodes older than cutoff, oldest first. */
  listCompressedEpisodesOlderThan(cutoffMs: number, limit: number): Episode[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM episodes WHERE compressed = 1 AND created_at < ?
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(cutoffMs, limit) as EpisodeRow[]
    return rows.map(rowToEpisode)
  }

  deleteEpisodes(ids: string[]): number {
    if (ids.length === 0) return 0
    const marks = ids.map(() => "?").join(",")
    // clear FK references first: memories may point here via source_episode_id
    this.db
      .prepare(`UPDATE memories SET source_episode_id = NULL WHERE source_episode_id IN (${marks})`)
      .run(...ids)
    const info = this.db.prepare(`DELETE FROM episodes WHERE id IN (${marks})`).run(...ids)
    this.db.prepare(`DELETE FROM episodes_fts WHERE id IN (${marks})`).run(...ids)
    return info.changes
  }

  /** All evictable memory candidates (not pinned, older than cutoff). */
  listEvictableMemories(cutoffMs: number, limit = 10000): Memory[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE pinned = 0 AND updated_at < ?
         ORDER BY updated_at ASC LIMIT ?`,
      )
      .all(cutoffMs, limit) as MemoryRow[]
    return rows.map(rowToMemory)
  }

  /**
   * Memories mined from a tool_event episode: the agent's own activity log
   * ("Command executed: ...", "Files changed: ...", tool failures). They
   * duplicate the episode archive, so the GC evicts them even when they are
   * recent and never accessed - their value never grows with time.
   *
   * The source episode decides, not the tag: a user message that reports an
   * error carries the same "auto:error" tag and is a real lesson.
   */
  listActivityLogMemories(limit = 10000): Memory[] {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM memories m
         JOIN episodes e ON e.id = m.source_episode_id
         WHERE m.pinned = 0 AND e.kind = 'tool_event'
         ORDER BY m.updated_at ASC LIMIT ?`,
      )
      .all(limit) as MemoryRow[]
    return rows.map(rowToMemory)
  }

  sizeBytes(): number {
    const pageCount = this.db.pragma("page_count", { simple: true }) as number
    const pageSize = this.db.pragma("page_size", { simple: true }) as number
    return pageCount * pageSize
  }

  vacuum(): void {
    this.db.exec("VACUUM")
  }

  tableCounts(): TableCounts {
    const memories = this.db.prepare(`SELECT COUNT(*) AS n FROM memories`).get() as { n: number }
    const episodes = this.db.prepare(`SELECT COUNT(*) AS n FROM episodes`).get() as { n: number }
    const compressedEpisodes = this.db
      .prepare(`SELECT COUNT(*) AS n FROM episodes WHERE compressed = 1`)
      .get() as { n: number }
    return {
      memories: memories.n,
      episodes: episodes.n,
      compressedEpisodes: compressedEpisodes.n,
    }
  }

  neverAccessedCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM memories WHERE access_count = 0`)
      .get() as { n: number }
    return row.n
  }

  memoryTypeCounts(): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT type, COUNT(*) AS n FROM memories
         WHERE superseded_by IS NULL GROUP BY type ORDER BY n DESC`,
      )
      .all() as Array<{ type: string; n: number }>
    return Object.fromEntries(rows.map((r) => [r.type, r.n]))
  }

  namespaceKindCounts(): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT
           CASE
             WHEN namespace = 'global' THEN 'global'
             WHEN namespace LIKE 'project:%' THEN 'project'
             WHEN namespace LIKE 'session:%' THEN 'session'
             ELSE 'other'
           END AS kind,
           COUNT(*) AS n
         FROM memories WHERE superseded_by IS NULL
         GROUP BY kind ORDER BY n DESC`,
      )
      .all() as Array<{ kind: string; n: number }>
    return Object.fromEntries(rows.map((r) => [r.kind, r.n]))
  }

  durableScopeCounts(): { shared: number; sessionOnly: number } {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN namespace = 'global' OR namespace LIKE 'project:%' THEN 1 ELSE 0 END)
             AS shared,
           SUM(CASE WHEN namespace LIKE 'session:%' THEN 1 ELSE 0 END) AS sessionOnly
         FROM memories
         WHERE superseded_by IS NULL
           AND type IN ('decision', 'preference', 'instruction')`,
      )
      .get() as { shared: number | null; sessionOnly: number | null }
    return { shared: row.shared ?? 0, sessionOnly: row.sessionOnly ?? 0 }
  }

  listSessionDurableMemories(): Memory[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memories m
         WHERE superseded_by IS NULL
           AND namespace LIKE 'session:%'
           AND type IN ('decision', 'preference', 'instruction')
         ORDER BY m.updated_at DESC`,
      )
      .all() as MemoryRow[]
    return rows.map(rowToMemory)
  }

  oldestTimestamps(): { episode: number | null; memory: number | null } {
    const ep = this.db.prepare(`SELECT MIN(created_at) AS t FROM episodes`).get() as {
      t: number | null
    }
    const mem = this.db.prepare(`SELECT MIN(created_at) AS t FROM memories`).get() as {
      t: number | null
    }
    return { episode: ep.t, memory: mem.t }
  }

  integrityCheck(): string {
    const rows = this.db.pragma("integrity_check") as Array<{
      integrity_check: string
    }>
    return rows[0]?.integrity_check ?? "unknown"
  }

  schemaVersion(): number {
    return schemaVersion(this.db)
  }

  migrationHistory(): MigrationRecord[] {
    return this.db
      .prepare(
        `SELECT version, applied_at AS appliedAt, app_version AS appVersion
         FROM schema_migrations ORDER BY version`,
      )
      .all() as MigrationRecord[]
  }

  recordMetric(event: string, durationMs: number): void {
    try {
      this.db
        .prepare(`INSERT INTO metrics (event, duration_ms, created_at) VALUES (?, ?, ?)`)
        .run(event, Math.max(0, Math.round(durationMs)), Date.now())
    } catch {
      // metrics must never break the instrumented path
    }
  }

  metricsSince(sinceMs: number, event?: string): MetricRow[] {
    const rows = (
      event
        ? this.db
            .prepare(
              `SELECT id, event, duration_ms AS durationMs, created_at AS createdAt
               FROM metrics WHERE created_at >= ? AND event = ?
               ORDER BY created_at DESC`,
            )
            .all(sinceMs, event)
        : this.db
            .prepare(
              `SELECT id, event, duration_ms AS durationMs, created_at AS createdAt
               FROM metrics WHERE created_at >= ?
               ORDER BY created_at DESC`,
            )
            .all(sinceMs)
    ) as MetricRow[]
    return rows
  }

  // -- self-tuning params (docs/SELF-TUNING.md) ------------------------------

  listParams(): ParamRow[] {
    return this.db
      .prepare(
        `SELECT key, value, generation, updated_at AS updatedAt, updated_by AS updatedBy
         FROM params ORDER BY key`,
      )
      .all() as ParamRow[]
  }

  setParams(entries: ParamWrite[]): void {
    // generation is monotonic per write, not a timestamp - consecutive
    // optimizer runs are ordered, and "flip back and forth" is detectable
    const current = this.db
      .prepare(`SELECT COALESCE(MAX(generation), 0) AS g FROM params`)
      .get() as { g: number }
    const generation = current.g + 1
    const now = Date.now()
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO params (key, value, generation, updated_at, updated_by)
       VALUES (?, ?, ?, ?, ?)`,
    )
    this.db.transaction(() => {
      for (const entry of entries) {
        stmt.run(entry.key, entry.value, generation, now, entry.updatedBy)
      }
    })()
  }

  insertParamReport(report: ParamReportRow): void {
    this.db
      .prepare(
        `INSERT INTO param_reports (id, created_at, generation, objective, promoted, bench)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        report.id,
        report.createdAt,
        report.generation,
        report.objective,
        report.promoted,
        report.bench,
      )
  }

  latestParamReport(): ParamReportRow | null {
    const row = this.db
      .prepare(
        `SELECT id, created_at AS createdAt, generation, objective, promoted, bench
         FROM param_reports ORDER BY created_at DESC LIMIT 1`,
      )
      .get() as ParamReportRow | undefined
    return row ?? null
  }

  // -- learned concept pairs (docs/SELF-TUNING.md §5) -------------------------

  listLearnedPairs(): LearnedPairRow[] {
    return this.db
      .prepare(
        `SELECT source, target, evidence, created_at AS createdAt, updated_at AS updatedAt
         FROM learned_pairs ORDER BY evidence DESC`,
      )
      .all() as LearnedPairRow[]
  }

  corroborateLearnedPair(source: string, target: string): void {
    this.db
      .prepare(
        `INSERT INTO learned_pairs (source, target, evidence, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?)
         ON CONFLICT (source, target) DO UPDATE SET
           evidence = evidence + 1,
           updated_at = excluded.updated_at`,
      )
      .run(source, target, Date.now(), Date.now())
  }

  deleteMetricsOlderThan(
    cutoffMs: number,
    counterCutoffMs?: number,
    counterEvents?: string[],
  ): number {
    // legacy call: one cutoff for everything
    if (counterCutoffMs === undefined || !counterEvents || counterEvents.length === 0) {
      return this.db.prepare(`DELETE FROM metrics WHERE created_at < ?`).run(cutoffMs).changes
    }
    const inList = `(${counterEvents.map(() => "?").join(",")})`
    let deleted = 0
    // latency samples follow the hot window
    deleted += this.db
      .prepare(`DELETE FROM metrics WHERE created_at < ? AND event NOT IN ${inList}`)
      .run(cutoffMs, ...counterEvents).changes
    // counters are the long-term evidence; 0 keeps them forever
    if (counterCutoffMs > 0) {
      deleted += this.db
        .prepare(`DELETE FROM metrics WHERE created_at < ? AND event IN ${inList}`)
        .run(counterCutoffMs, ...counterEvents).changes
    }
    return deleted
  }
}
