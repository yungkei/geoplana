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
// FTS query building
// ---------------------------------------------------------------------------

const MIN_FTS_TERM_CHARS = 3 // trigram tokenizer cannot match shorter terms

function splitTerms(query: string): string[] {
  return query
    .split(/[\s,，。、；;：:！!？?()（）[\]{}"']+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}

/**
 * Scripts written without spaces between words need n-gram query expansion
 * (the trigram index matches exact substrings, so a long sentence as one
 * term would never match). Covers: CJK unified + ext-A + compat, Japanese
 * kana, Korean Hangul, Thai, Lao, Khmer, Myanmar.
 */
const SPACELESS_SCRIPT_PATTERN = /[㐀-䶿一-鿿豈-﫿぀-ゟ゠-ヿ가-힯ᄀ-ᅟ฀-๿ເ-໿က-ၟក-៹]/

/**
 * English stopwords carry no retrieval signal but match nearly every document
 * through the trigram index ("the" is a substring of "the", "other", ...).
 * Dropping them prevents false-positive hits driven purely by glue words.
 * CJK terms are unaffected (they are n-gram expanded, never in this list).
 * If filtering would leave no terms at all, the originals are kept.
 */

/**
 * Build an FTS5 query from free text.
 * ASCII terms are quoted phrases; CJK terms are expanded into sliding
 * 3-char grams joined with OR, because the trigram tokenizer matches
 * exact substrings (a long CJK sentence as one term would never match).
 */
const FTS_STOPWORDS = new Set([
  "a",
  "an",
  "am",
  "are",
  "is",
  "it",
  "to",
  "in",
  "on",
  "of",
  "we",
  "he",
  "me",
  "my",
  "us",
  "do",
  "be",
  "by",
  "at",
  "or",
  "if",
  "as",
  "so",
  "up",
  "no",
  "go",
  "i",
  "the",
  "and",
  "for",
  "was",
  "were",
  "what",
  "why",
  "how",
  "did",
  "does",
  "with",
  "this",
  "that",
  "from",
  "have",
  "has",
  "not",
  "you",
  "your",
  "our",
  "who",
  "when",
  "where",
  "which",
  "can",
  "could",
  "should",
  "would",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "about",
  "into",
  "over",
  "after",
  "before",
  "because",
  "but",
  "all",
  "any",
  "she",
  "her",
  "him",
  "his",
  "its",
  "they",
  "them",
  "their",
  "there",
  "here",
  "out",
  "off",
  "too",
  "very",
  "just",
  "tell",
  "give",
  "show",
  "let",
  "get",
  "got",
])

/**
 * Build an FTS5 query from free text.
 * ASCII terms are quoted phrases; CJK terms are expanded into sliding
 * 3-char grams joined with OR, because the trigram tokenizer matches
 * exact substrings (a long CJK sentence as one term would never match).
 * Stopwords are dropped from both the FTS terms and the mandatory LIKE
 * short-term filters; a query made only of stopwords falls back to the
 * raw terms so it still searches something.
 */
function buildFtsQuery(query: string): { fts: string; shortTerms: string[] } {
  const ftsTerms: string[] = []
  const shortTerms: string[] = []
  const rawFtsTerms: string[] = []
  const rawShortTerms: string[] = []
  for (const term of splitTerms(query)) {
    const chars = [...term]
    if (chars.length < MIN_FTS_TERM_CHARS) {
      rawShortTerms.push(term)
      if (!FTS_STOPWORDS.has(term.toLowerCase())) shortTerms.push(term)
      continue
    }
    if (SPACELESS_SCRIPT_PATTERN.test(term)) {
      const grams = new Set<string>()
      for (let i = 0; i + MIN_FTS_TERM_CHARS <= chars.length; i++) {
        grams.add(chars.slice(i, i + MIN_FTS_TERM_CHARS).join(""))
      }
      ftsTerms.push(...grams)
      rawFtsTerms.push(...grams)
    } else {
      rawFtsTerms.push(term)
      if (!FTS_STOPWORDS.has(term.toLowerCase())) ftsTerms.push(term)
    }
  }
  // fallback: a query made only of stopwords must still search something
  const effectiveFts = ftsTerms.length > 0 ? ftsTerms : rawFtsTerms
  const effectiveShort = ftsTerms.length > 0 || shortTerms.length > 0 ? shortTerms : rawShortTerms
  const fts = effectiveFts.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ")
  return { fts, shortTerms: effectiveShort }
}

function likeClauses(column: string, terms: string[]): { sql: string; params: string[] } {
  if (terms.length === 0) return { sql: "", params: [] }
  const sql = terms.map(() => `${column} LIKE ?`).join(" AND ")
  return { sql, params: terms.map((t) => `%${t}%`) }
}

// ---------------------------------------------------------------------------
// Filters shared by list/search
// ---------------------------------------------------------------------------

import type {
  EpisodeFilter,
  MemoryFilter,
  MetricRow,
  MigrationRecord,
  SearchRow,
  Storage,
  TableCounts,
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
    const { fts, shortTerms } = buildFtsQuery(query)
    const { sql: fsql, params: fparams } = memoryFilterSql(filter)
    const limit = filter.limit ?? 50

    if (fts.length > 0) {
      const like = likeClauses("m.content", shortTerms)
      const rows = this.db
        .prepare(
          `SELECT m.id AS id, bm25(memories_fts) AS rank
           FROM memories_fts f JOIN memories m ON m.id = f.id
           WHERE memories_fts MATCH ?${fsql}
           ${like.sql ? ` AND ${like.sql}` : ""}
           ORDER BY rank LIMIT ?`,
        )
        .all(fts, ...fparams, ...like.params, limit) as Array<{
        id: string
        rank: number
      }>
      return rows
    }

    if (shortTerms.length > 0) {
      // all terms too short for trigram: plain LIKE fallback
      const like = likeClauses("m.content", shortTerms)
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
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""
    const rows = this.db
      .prepare(`SELECT * FROM episodes ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, filter.limit ?? 100) as EpisodeRow[]
    return rows.map(rowToEpisode)
  }

  searchEpisodes(query: string, filter: { namespaces?: string[]; limit?: number }): SearchRow[] {
    const { fts, shortTerms } = buildFtsQuery(query)
    const limit = filter.limit ?? 50
    const ns =
      filter.namespaces && filter.namespaces.length > 0
        ? ` AND e.namespace IN (${filter.namespaces.map(() => "?").join(",")})`
        : ""
    const nsParams = filter.namespaces ?? []

    if (fts.length > 0) {
      const like = likeClauses("e.content", shortTerms)
      return this.db
        .prepare(
          `SELECT e.id AS id, bm25(episodes_fts) AS rank
           FROM episodes_fts f JOIN episodes e ON e.id = f.id
           WHERE episodes_fts MATCH ?${ns}
           ${like.sql ? ` AND ${like.sql}` : ""}
           ORDER BY rank LIMIT ?`,
        )
        .all(fts, ...nsParams, ...like.params, limit) as Array<{
        id: string
        rank: number
      }>
    }
    if (shortTerms.length > 0) {
      const like = likeClauses("e.content", shortTerms)
      return this.db
        .prepare(
          `SELECT e.id AS id, 0.0 AS rank FROM episodes e
           WHERE ${like.sql}${ns} ORDER BY e.created_at DESC LIMIT ?`,
        )
        .all(...like.params, ...nsParams, limit) as Array<{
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

  deleteMetricsOlderThan(cutoffMs: number): number {
    return this.db.prepare(`DELETE FROM metrics WHERE created_at < ?`).run(cutoffMs).changes
  }
}
