import type { Episode, EpisodeKind, Memory, MemoryType, UpdateMemoryInput } from "../types.js"

export interface MemoryFilter {
  namespaces?: string[]
  types?: MemoryType[]
  includeSuperseded?: boolean
  pinnedOnly?: boolean
  limit?: number
  offset?: number
}

export interface EpisodeFilter {
  namespaces?: string[]
  sessionId?: string
  kind?: EpisodeKind
  /** only episodes created at or after this timestamp */
  createdAfter?: number
  limit?: number
}

/** candidate ids ordered best-first, with the engine's raw rank */
export interface SearchRow {
  id: string
  rank: number
}

export interface TableCounts {
  memories: number
  episodes: number
  compressedEpisodes: number
}

export interface MigrationRecord {
  version: number
  appliedAt: number
  appVersion: string | null
}

/** one runtime latency sample (hook event, search query, capture pipeline) */
export interface MetricRow {
  id: number
  event: string
  durationMs: number
  createdAt: number
}

/** one row of the params table - a tunable scalar override */
export interface ParamRow {
  key: string
  value: number
  generation: number
  updatedAt: number
  updatedBy: string
}

/** one write of the params table - atomic per generation */
export interface ParamWrite {
  key: string
  value: number
  updatedBy: string
}

/** one recall of a decision memory, read off a query-log episode hit */
export interface TimelineRecall {
  at: number
  query: string
  rank: number
  branch: string
  /**
   * useful/useless = explicit feedback written back onto the hit;
   * used = deliberately fetched but never rated; unlabeled = no outcome
   */
  outcome: "useful" | "useless" | "used" | "unlabeled"
}

export interface DecisionTimelineEntry {
  memory: Memory
  recalls: TimelineRecall[]
}

export interface DecisionTimelineResult {
  /** newest decision first; recalls oldest-first, then rank within a query */
  decisions: DecisionTimelineEntry[]
  /**
   * compressed query episodes inside the window: their hit metadata is
   * gone, so they cannot contribute recalls - reported so a low recall
   * count stays explainable
   */
  compressedSkipped: number
}

// -- session conversation flow (docs/FLOW-DESIGN.md) ---------------------------

export interface FlowHit {
  id: string
  rank: number
  branch: string
  outcome: "useful" | "useless" | "used" | "unlabeled"
  /** when the outcome was written back (P2); older logs have none */
  feedbackAt?: number
}

/** node ids are prefixed (e:/m:) so episode and memory ids never collide */
export type FlowNode =
  | { kind: "capture"; id: string; at: number; text: string; episodeKind: string }
  | { kind: "compact"; id: string; at: number }
  | { kind: "recall"; id: string; at: number; query: string; hits: FlowHit[] }
  | {
      kind: "decision"
      id: string
      at: number
      text: string
      sourceEpisodeId: string | null
      supersededBy: string | null
    }
  /** P2 paired correction: a resolve/update note episode with its memory ids */
  | { kind: "correction"; id: string; at: number; event: string; action: string; ids: string[] }

export interface SessionSummary {
  id: string
  startedAt: number
  lastAt: number
  events: number
  /** decisions linked to this session through their sourceEpisodeId */
  decisions: number
}

export type SessionFlowResult =
  | { mode: "sessions"; sessions: SessionSummary[] }
  | {
      mode: "flow"
      session: string
      nodes: FlowNode[]
      /** compressed episodes skipped (their content is not readable inline) */
      compressedSkipped: number
      /** true when the per-session node cap truncated the stream */
      truncated: boolean
    }

/** one optimizer report row */
export interface ParamReportRow {
  id: string
  createdAt: number
  generation: number
  objective: string
  promoted: string
  bench: string
}

/** one learned concept pair (source token -> added expansion term) */
export interface LearnedPairRow {
  source: string
  target: string
  evidence: number
  createdAt: number
  updatedAt: number
}

/**
 * Storage abstraction. Every core service depends only on this interface,
 * so the underlying engine (SQLite today) can later be swapped for a
 * higher-performance store (e.g. an embedded KV + vector engine, or a
 * client-server database) without touching business logic.
 *
 * Semantics that implementations MUST preserve:
 *  - ids are opaque strings; ordering contracts of list/search methods hold
 *  - search* methods return best-first candidates with an engine rank
 *  - markEpisodeCompressed removes the episode from the search index but
 *    keeps it retrievable by getEpisode (transparent decompression)
 *  - all write methods are durable once they return
 */
export interface Storage {
  close(): void

  // -- memories ------------------------------------------------------------
  insertMemory(memory: Memory): void
  getMemory(id: string): Memory | null
  updateMemory(id: string, patch: UpdateMemoryInput): Memory | null
  /**
   * Shallow-merge keys into metadata WITHOUT touching updated_at, access
   * counters or FTS. Credit/recall bookkeeping uses this so that writing
   * outcome metadata never masquerades as freshness (which would boost
   * recency and re-surface the item).
   */
  mergeMemoryMetadata(id: string, patch: Record<string, unknown>): void
  /** bounded query over recall-credit metadata (UMP implicit credit) */
  listRecallCredits(filter: {
    pendingSessionId?: string
    cooling?: boolean
    limit: number
  }): Memory[]
  deleteMemory(id: string): boolean
  listMemories(filter: MemoryFilter): Memory[]
  findMemoryByHash(namespace: string, contentHash: string): Memory | null
  supersede(oldId: string, newId: string): void
  /** move a memory to another namespace (scope migration) */
  moveMemoryToNamespace(id: string, namespace: string): boolean
  touchMemory(id: string): void
  bumpImportance(id: string, delta: number): void
  searchMemories(query: string, filter: MemoryFilter): SearchRow[]
  /**
   * capture-order neighbours of a memory within its own namespace: the
   * rows inserted immediately before and after it. Insertion order is
   * the conversation's own order for dialogue-derived stores (uuidv7 ids
   * are time-ordered in production), so the neighbours form the context
   * ring around a hit - an answer turn usually sits one row away from
   * the question-echo turn that matches the query lexically.
   */
  getAdjacentMemories(id: string): { prev: Memory | null; next: Memory | null }
  /**
   * Optional hybrid retrieval (docs/EMBEDDING-DESIGN.md): persist one
   * memory's vector with its model tag. Vectors follow the same
   * non-deletion rule as memories - a failed embed leaves the column
   * NULL and the memory fully usable.
   */
  setMemoryEmbedding(id: string, model: string, vector: number[]): void
  /**
   * All current-model vectors in the searched namespaces (active rows
   * only unless includeSuperseded). Backend decision A: Float32 blobs
   * scanned in JS - bounded by the documented <=20k memories scale
   * note, no native vector extension.
   */
  memoryEmbeddings(input: {
    model: string
    namespaces?: string[]
    includeSuperseded?: boolean
  }): Array<{ id: string; vector: Float32Array }>
  /** rows whose vector is missing or from another model - the lazy backfill queue */
  memoriesMissingEmbeddings(model: string, limit: number): Memory[]
  /**
   * Decision memories created inside the window, each with the recalls
   * the query log attributes to them (docs/TIMELINE-DESIGN.md). Purely
   * read-only: aggregates the memories table and query-log episodes,
   * capped at 10 recalls per decision so one hot decision cannot crowd
   * the report. Never invents recall lines from counters.
   */
  decisionTimeline(input: {
    sinceMs: number
    limit: number
    includeSuperseded: boolean
    /** memory type to report on (default "decision"; preference/instruction/etc. work too) */
    type?: string
  }): DecisionTimelineResult
  /**
   * Session conversation flow (docs/FLOW-DESIGN.md): with no sessionId,
   * recent sessions by activity; with one, the ordered event stream -
   * captures, compaction bookmarks, recall nodes with their hits, and
   * decisions linked by sourceEpisodeId. Influence edges are computed
   * core-side (core/flow.ts owns the similarity math); they are temporal
   * associations, never causal claims. Resolve metric rows carry no
   * session attribution, so unpaired correction ticks are deliberately
   * absent. Strictly read-only.
   */
  sessionFlow(input: { sessionId?: string; sinceMs: number; limit?: number }): SessionFlowResult
  /**
   * Continuity evidence for the user-facing value report: how many
   * distinct sessions (and projects, from query-log namespaces) used
   * memories in the window, and how many compaction snapshots were
   * rescued. Read-only, derived from the same query log.
   */
  recallContinuity(input: { sinceMs: number }): {
    sessions: number
    projects: number
    snapshots: number
  }
  /**
   * Value by memory source (P3): for each provenance (user_stated /
   * ai_derived / qa_derived), how many memories exist, how many were
   * recalled, and how their outcomes split. This is the evidence for
   * "AI/QA-derived memories actually prove useful", not just counts.
   */
  provenanceValueStats(input: {
    sinceMs: number
  }): Record<
    string,
    { memories: number; recalled: number; recalls: number; useful: number; useless: number }
  >

  // -- episodes ------------------------------------------------------------
  insertEpisode(episode: Episode): void
  getEpisode(id: string): Episode | null
  findEpisodeByHash(contentHash: string): Episode | null
  /**
   * Shallow-merge a patch into an episode's metadata. This is the evidence
   * write-back path: when a surfaced memory is later fetched or rated, the
   * outcome is written onto the query-log hit that produced it, so the
   * quality report can compute "queries that produced a used hit" instead
   * of only global outcome counters.
   */
  updateEpisodeMetadata(id: string, patch: Record<string, unknown>): void
  listEpisodes(filter: EpisodeFilter): Episode[]
  searchEpisodes(
    query: string,
    filter: {
      namespaces?: string[]
      limit?: number
      /**
       * kinds kept out of the result - the query log is evidence for the
       * quality report, not content, so it never shows up in archive search
       */
      excludeKinds?: EpisodeKind[]
    },
  ): SearchRow[]
  /**
   * Project attribution per session, derived from the projectDir recorded on
   * episodes. This is what makes a session's memories attributable to a
   * project - and therefore movable into a shared scope.
   */
  sessionProjectMap(): Array<{ sessionId: string; projectDir: string }>

  // -- retention lifecycle ---------------------------------------------------
  listHotEpisodesOlderThan(cutoffMs: number, kinds: EpisodeKind[], limit: number): Episode[]
  markEpisodeCompressed(id: string, blob: Buffer, digest: string): void
  listCompressedEpisodesOlderThan(cutoffMs: number, limit: number): Episode[]
  deleteEpisodes(ids: string[]): number
  listEvictableMemories(cutoffMs: number, limit?: number): Memory[]
  /**
   * Memories that mirror the agent's own activity log - they were mined
   * from a tool_event episode ("Command executed: ...", "Files changed:
   * ..."). They are not memories: the episode archive keeps the same
   * information losslessly, and measured on a real store 73% of them were
   * never read even once. The GC evicts them regardless of age and score.
   */
  listActivityLogMemories(limit?: number): Memory[]

  // -- maintenance & introspection -------------------------------------------
  sizeBytes(): number
  vacuum(): void
  tableCounts(): TableCounts
  /** memories never read since creation (usage assurance metric) */
  neverAccessedCount(): number
  /** active memories per type - the memory mix tells whether extraction is useful */
  memoryTypeCounts(): Record<string, number>
  /**
   * Active memories grouped by namespace KIND (global / project / session /
   * other) - how far memory actually spreads across sessions. Raw namespace
   * names are deliberately not exposed: they can contain local paths.
   */
  namespaceKindCounts(): Record<string, number>
  /**
   * Durable memories (decisions, preferences, instructions) split by whether
   * they live in a shared scope (global / project) or are locked in a
   * session. This is the cross-session promise, measured.
   */
  durableScopeCounts(): { shared: number; sessionOnly: number }
  /** durable memories still sitting in a session scope */
  listSessionDurableMemories(): Memory[]
  oldestTimestamps(): { episode: number | null; memory: number | null }
  integrityCheck(): string
  schemaVersion(): number
  migrationHistory(): MigrationRecord[]

  // -- performance metrics ---------------------------------------------------
  /** record one latency sample; implementations must not throw */
  recordMetric(event: string, durationMs: number): void
  /** samples since a timestamp, newest-first, optionally one event type */
  metricsSince(sinceMs: number, event?: string): MetricRow[]

  // -- self-tuning params (docs/SELF-TUNING.md) -------------------------------
  /**
   * All rows of the params table (key -> value/generation). Missing keys
   * simply are not in the map; readers fall back to code defaults.
   */
  listParams(): ParamRow[]
  /**
   * Write params atomically as one generation (single transaction): the
   * optimizer's promote and the user's reset both go through this, so a
   * crash mid-write leaves the previous generation intact.
   */
  setParams(entries: ParamWrite[]): void
  /** insert one optimizer report row */
  insertParamReport(report: ParamReportRow): void
  /** most recent optimizer report, null when none */
  latestParamReport(): ParamReportRow | null

  // -- learned concept pairs (docs/SELF-TUNING.md §5) -------------------------
  /** every learned pair row, active or not (evidence count decides) */
  listLearnedPairs(): LearnedPairRow[]
  /**
   * Add one corroboration for a (source, target) pair: insert if new,
   * increment evidence otherwise. Never deletes.
   */
  corroborateLearnedPair(source: string, target: string): void
  /**
   * Prune metric samples. Latency events die with the hot window; counter
   * events are the long-term evidence (zero-hit trend, extraction
   * outcomes), so they get their own cutoff. counterCutoffMs = 0 keeps
   * counters forever.
   */
  deleteMetricsOlderThan(
    cutoffMs: number,
    counterCutoffMs?: number,
    counterEvents?: string[],
  ): number
}
