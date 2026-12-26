import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import type { Config } from "../config.js"
import type { Storage } from "../storage/storage.js"
import type { Episode, Memory } from "../types.js"
import { APP_VERSION } from "../version.js"
import { EXTRACTOR_NAMES } from "./extractors.js"
import { COUNTER_EVENTS } from "./metrics.js"
import { suspendedExtractors } from "./params.js"
import { sharingBlock } from "./promotion.js"
import { namespaceKind } from "./scope.js"

const DAY_MS = 86_400_000

export interface RetentionStats {
  dbSizeBytes: number
  dbSizeMb: number
  maxStorageMb: number
  overQuota: boolean
  memories: number
  neverAccessed: number
  /** share of memories never read since creation (0..1) */
  neverAccessedRate: number
  /** active memories per type - the memory mix */
  memoryTypes: Record<string, number>
  /** active memories per namespace kind (global/project/session/other) */
  namespaceKinds: Record<string, number>
  /**
   * Durable memories (decisions, preferences, instructions) and where they
   * live:
   * - shared: in a global or project scope, so every later session reads them
   * - locked: in a session scope but qualifying for sharing - the backlog
   *   `geoplana migrate` would move
   * - sessionOnly: every durable memory still in a session scope, including
   *   the ones that do not qualify and are meant to stay there
   */
  durableScope: { shared: number; locked: number; sessionOnly: number }
  episodes: number
  compressedEpisodes: number
  hotEpisodes: number
  oldestEpisodeAt: number | null
  oldestMemoryAt: number | null
}

export interface GcReport {
  dryRun: boolean
  beforeMb: number
  afterMb: number
  compressed: number
  coldExported: number
  evictedMemories: number
  /**
   * activity-log memories evicted in this run: they mirrored the agent's
   * own tool events and duplicated the episode archive
   */
  activityLogsEvicted: number
  /** latency samples pruned (kept for the same hot window as episodes) */
  metricsPruned: number
  backupFile: string | null
  vacuumed: boolean
}

/**
 * The recall quality report: computed from the query-log episodes and the
 * outcome counters, so recall can be judged on evidence instead of
 * anecdote. This is the measurement layer the later self-tuning replays.
 */
export interface QualityReport {
  windowDays: number
  queryLog: {
    total: number
    /** searches that surfaced nothing */
    zeroHits: number
    zeroRate: number
    avgHits: number
    /** searches with a namespace filter (the hook path) */
    filtered: number
    /** searches without one (manual memory_search) */
    unfiltered: number
    unfilteredZeroRate: number
    /** queries where at least one hit came from the LIKE branch */
    likeTouched: number
    /** queries the LIKE branch saved single-handedly (all its hits) */
    likeRescued: number
    /** queries where at least one hit matched only expansion-added terms */
    expansionTouched: number
    /** queries the concept-table expansion saved single-handedly */
    expansionRescued: number
    /** share of hits per namespace kind - never the raw (path-bearing) names */
    scopeShare: { global: number; project: number; session: number; other: number }
    /** share of rank-1 hits per namespace kind: who occupies the top slot */
    top1ScopeShare: { global: number; project: number; session: number; other: number }
    /**
     * queries whose hits were later fetched or rated useful - the
     * per-query success rate, strictly better than the zero-hit rate:
     * a query with hits that helped nobody still fails here.
     */
    usedQueries: number
    /** usedQueries / total */
    usedRate: number
    /** queries whose hits were rated useless - found, but did not help */
    uselessQueries: number
    /**
     * queries carrying any written-back outcome (used or useless). This is
     * the label coverage the self-tuning exit gate counts: parameters are
     * only promoted against queries whose outcome is known.
     */
    labeledQueries: number
  }
  outcomes: {
    /** surfaced memories later used (explicit feedback or deliberate fetch) */
    used: number
    /** the average rank used memories had in the search that surfaced them */
    avgUsedRank: number
    useful: number
    useless: number
    /**
     * per memory type: how many exist, how many were ever read, and the
     * useful/useless feedback they accumulated. "decisions that were read
     * and rated useful" is the value metric a counter alone cannot give -
     * the counts live on each memory, so this is a report-time aggregate.
     */
    byType: Record<string, { total: number; accessed: number; useful: number; useless: number }>
  }
  extraction: {
    /** candidates each extractor produced over the window */
    perExtractor: Record<string, number>
    /**
     * feedback outcomes per extractor over the window (docs/SELF-TUNING.md
     * §11b) - the counters that explain why an extractor is suspended
     */
    outcomes: Record<string, { useful: number; useless: number }>
    /** extractors currently skipped on capture (params flag = 1) */
    suspended: string[]
    /** promotion gate: durable statements that reached a shared scope */
    promoteShared: number
    /** promotion gate: fragments kept in the session scope */
    promoteBlocked: number
    /** promotion gate: candidates kept in the session scope because their source episode recorded no user voice */
    promoteBlockedRole: number
  }
  /**
   * The memory value audit: d3 = durable and shared (steers a future
   * agent), d2 = durable but stranded in a session scope (geoplana migrate
   * moves these), d1 = read at least once (retrievable context), d0 = the
   * rest (noise). Watching the d0 share is how you know the store stays
   * clean.
   */
  valueAudit: { d0: number; d1: number; d2: number; d3: number }
}

/**
 * Retention lifecycle (design: three tiers):
 *
 *   hot   full text + FTS searchable      (< hotDays)
 *   warm  gzip-compressed in DB,          (long-term retention; ~20-30% size)
 *         digest kept, decompress on read
 *   cold  exported to .jsonl.gz archive   (>= coldDays; 0 = keep warm forever)
 *         files, removed from DB
 *
 * Size quota (maxStorageMb) escalates GC: compress earlier, export the
 * coldest first, then evict memories by ascending effective score.
 * Pinned memories are never evicted. Every deletion is preceded by a
 * backup export under ~/.geoplana/backups/.
 */
export class RetentionService {
  constructor(
    private readonly storage: Storage,
    private readonly config: Config,
    private readonly backupDir: string,
  ) {}

  /**
   * Where the durable memories live, and how many of them are stuck.
   *
   * "locked" counts only the memories that qualify for sharing - the ones
   * `geoplana migrate` would move. Counting every session-scoped decision
   * would report the fragments that are meant to stay as a backlog, which
   * would be a lie: those are not waiting to be promoted.
   */
  private durableScope(): { shared: number; locked: number; sessionOnly: number } {
    const counts = this.storage.durableScopeCounts()
    const sessionDurable = this.storage.listSessionDurableMemories()
    const locked = sessionDurable.filter((m) => sharingBlock(this.storage, m) === null).length
    return { shared: counts.shared, locked, sessionOnly: counts.sessionOnly }
  }

  stats(): RetentionStats {
    const counts = this.storage.tableCounts()
    const oldest = this.storage.oldestTimestamps()
    const bytes = this.storage.sizeBytes()
    const maxMb = this.config.retention.maxStorageMb
    const neverAccessed = this.storage.neverAccessedCount()
    return {
      dbSizeBytes: bytes,
      dbSizeMb: bytes / (1024 * 1024),
      maxStorageMb: maxMb,
      overQuota: maxMb > 0 && bytes > maxMb * 1024 * 1024,
      memories: counts.memories,
      neverAccessed,
      neverAccessedRate:
        counts.memories > 0 ? Math.round((neverAccessed / counts.memories) * 100) / 100 : 0,
      memoryTypes: this.storage.memoryTypeCounts(),
      namespaceKinds: this.storage.namespaceKindCounts(),
      durableScope: this.durableScope(),
      episodes: counts.episodes,
      compressedEpisodes: counts.compressedEpisodes,
      hotEpisodes: counts.episodes - counts.compressedEpisodes,
      oldestEpisodeAt: oldest.episode,
      oldestMemoryAt: oldest.memory,
    }
  }

  /**
   * Evidence-based recall quality: what the searches produced, which
   * branch earned its keep, which extractor fires, and how much of the
   * store is noise. Computed on demand from the query-log episodes and
   * the outcome counters - the report is only as good as the evidence,
   * which is why the query log is on by default.
   */
  qualityReport(days = 30): QualityReport {
    const since = Date.now() - days * DAY_MS
    const episodes = this.storage.listEpisodes({
      kind: "query",
      createdAfter: since,
      limit: 10000,
    })

    let zeroHits = 0
    let likeTouched = 0
    let likeRescued = 0
    let expansionTouched = 0
    let expansionRescued = 0
    let filtered = 0
    let unfiltered = 0
    let unfilteredZero = 0
    let totalHits = 0
    let usedQueries = 0
    let uselessQueries = 0
    let labeledQueries = 0
    const scopeShare = { global: 0, project: 0, session: 0, other: 0 }
    const top1ScopeShare = { global: 0, project: 0, session: 0, other: 0 }
    for (const episode of episodes) {
      const hits = Array.isArray(episode.metadata.hits) ? episode.metadata.hits : []
      const hasNamespaces =
        Array.isArray(episode.metadata.namespaces) && episode.metadata.namespaces.length > 0
      if (hasNamespaces) filtered++
      else {
        unfiltered++
        if (hits.length === 0) unfilteredZero++
      }
      // per-query outcomes: flags written back by memory_get / feedback
      let queryUsed = false
      let queryUseless = false
      for (const hit of hits) {
        if (typeof hit !== "object" || hit === null) continue
        const entry = hit as { used?: unknown; useful?: unknown; useless?: unknown }
        if (entry.used === true || entry.useful === true) queryUsed = true
        if (entry.useless === true) queryUseless = true
      }
      if (queryUsed) usedQueries++
      if (queryUseless) uselessQueries++
      if (queryUsed || queryUseless) labeledQueries++
      if (hits.length === 0) {
        zeroHits++
        continue
      }
      totalHits += hits.length
      let likeCount = 0
      let expansionOnlyCount = 0
      let branchHits = 0
      for (const hit of hits) {
        if (typeof hit !== "object" || hit === null) continue
        const entry = hit as {
          branch?: unknown
          nsKind?: unknown
          expansionOnly?: unknown
          rank?: unknown
        }
        // the context ring is not retrieval evidence: a neighbour was
        // surfaced because a strong hit sits next to it, not because any
        // branch matched it. Rescue rates are computed over direct
        // (fts/like) hits only, or every ringed query would dilute them.
        if (entry.branch === "ctx") continue
        branchHits++
        if (entry.branch === "like") likeCount++
        if (entry.expansionOnly === true) expansionOnlyCount++
        const kind = typeof entry.nsKind === "string" ? entry.nsKind : "other"
        if (kind in scopeShare) {
          scopeShare[kind as keyof typeof scopeShare]++
          if (entry.rank === 1) top1ScopeShare[kind as keyof typeof top1ScopeShare]++
        }
      }
      if (likeCount > 0) likeTouched++
      if (branchHits > 0 && likeCount === branchHits) likeRescued++
      if (expansionOnlyCount > 0) expansionTouched++
      if (branchHits > 0 && expansionOnlyCount === branchHits) expansionRescued++
    }

    const counts = new Map<string, number>()
    const sums = new Map<string, number>()
    for (const row of this.storage.metricsSince(since)) {
      counts.set(row.event, (counts.get(row.event) ?? 0) + 1)
      sums.set(row.event, (sums.get(row.event) ?? 0) + row.durationMs)
    }
    const perExtractor: Record<string, number> = {}
    const extractionOutcomes: Record<string, { useful: number; useless: number }> = {}
    // exact extractor names only: `extract:<name>:useful` outcome rows
    // share the prefix and must not leak into the candidate counts
    for (const name of EXTRACTOR_NAMES) {
      const fired = sums.get(`extract:${name}`)
      if (fired !== undefined) perExtractor[name] = fired
      const useful = counts.get(`extract:${name}:useful`) ?? 0
      const useless = counts.get(`extract:${name}:useless`) ?? 0
      if (useful > 0 || useless > 0) extractionOutcomes[name] = { useful, useless }
    }

    const all = this.storage.listMemories({ limit: 10000 })
    const locked = new Set(
      this.storage
        .listSessionDurableMemories()
        .filter((m) => sharingBlock(this.storage, m) === null)
        .map((m) => m.id),
    )
    const valueAudit = { d0: 0, d1: 0, d2: 0, d3: 0 }
    const byType: Record<
      string,
      { total: number; accessed: number; useful: number; useless: number }
    > = {}
    for (const memory of all) {
      const durable =
        memory.type === "decision" || memory.type === "preference" || memory.type === "instruction"
      const kind = namespaceKind(memory.namespace)
      if (durable && (kind === "global" || kind === "project")) valueAudit.d3++
      else if (locked.has(memory.id)) valueAudit.d2++
      else if (memory.accessCount > 0) valueAudit.d1++
      else valueAudit.d0++
      let bucket = byType[memory.type]
      if (!bucket) {
        bucket = { total: 0, accessed: 0, useful: 0, useless: 0 }
        byType[memory.type] = bucket
      }
      bucket.total++
      if (memory.accessCount > 0) bucket.accessed++
      const meta = memory.metadata as Record<string, unknown>
      bucket.useful += typeof meta.feedbackUseful === "number" ? meta.feedbackUseful : 0
      bucket.useless += typeof meta.feedbackUseless === "number" ? meta.feedbackUseless : 0
    }

    const total = episodes.length
    return {
      windowDays: days,
      queryLog: {
        total,
        zeroHits,
        zeroRate: total > 0 ? round2(zeroHits / total) : 0,
        avgHits: total > 0 ? round2(totalHits / total) : 0,
        filtered,
        unfiltered,
        unfilteredZeroRate: unfiltered > 0 ? round2(unfilteredZero / unfiltered) : 0,
        likeTouched,
        likeRescued,
        expansionTouched,
        expansionRescued,
        scopeShare,
        top1ScopeShare,
        usedQueries,
        usedRate: total > 0 ? round2(usedQueries / total) : 0,
        uselessQueries,
        labeledQueries,
      },
      outcomes: {
        used: counts.get("recall:used") ?? 0,
        /** the rank used memories had in the search that surfaced them */
        avgUsedRank:
          (counts.get("recall:used") ?? 0) > 0
            ? round2((sums.get("recall:used") ?? 0) / (counts.get("recall:used") ?? 1))
            : 0,
        useful: counts.get("feedback:useful") ?? 0,
        useless: counts.get("feedback:useless") ?? 0,
        byType,
      },
      extraction: {
        perExtractor,
        outcomes: extractionOutcomes,
        suspended: [...suspendedExtractors(this.storage)],
        promoteShared: counts.get("promote:shared") ?? 0,
        promoteBlocked: counts.get("extract:blocked:fragment") ?? 0,
        promoteBlockedRole: counts.get("promote:blocked:role") ?? 0,
      },
      valueAudit,
    }
  }

  gc(opts: { dryRun?: boolean } = {}): GcReport {
    const dryRun = opts.dryRun ?? false
    const r = this.config.retention
    const now = Date.now()
    const before = this.storage.sizeBytes()
    let backupFile: string | null = null
    let compressed = 0
    let coldExported = 0
    let evicted = 0
    let activityLogsEvicted = 0

    const ensureBackup = (): string => {
      if (!backupFile) {
        mkdirSync(this.backupDir, { recursive: true })
        backupFile = join(
          this.backupDir,
          `gc-backup-${new Date(now).toISOString().replace(/[:.]/g, "-")}.jsonl.gz`,
        )
        if (!dryRun) writeFileSync(backupFile, "")
      }
      return backupFile
    }
    const backupRows = (kind: string, rows: unknown[]) => {
      if (rows.length === 0) return
      for (const row of rows) {
        pendingBackup.push(JSON.stringify({ layer: kind, ...(row as object) }))
      }
    }
    const pendingBackup: string[] = []
    const flushBackup = () => {
      if (pendingBackup.length === 0 || dryRun) return
      // format header: future importers must key off format/formatVersion
      const header = JSON.stringify({
        format: "geoplana-backup",
        formatVersion: 1,
        exportedAt: new Date(now).toISOString(),
        appVersion: APP_VERSION,
      })
      writeFileSync(
        ensureBackup(),
        gzipSync(Buffer.from(`${header}\n${pendingBackup.join("\n")}\n`, "utf8")),
      )
    }

    // -- tier 1: hot -> warm (gzip) ------------------------------------------
    const overQuota = (): boolean =>
      r.maxStorageMb > 0 && this.storage.sizeBytes() > r.maxStorageMb * 1024 * 1024
    // when over quota the hot window shrinks to escalate compression
    const escalate = overQuota()
    const hotDays = escalate ? Math.min(r.hotDays, 1) : r.hotDays

    const hotCutoff = now - hotDays * DAY_MS
    const snapCutoff = now - r.snapshotHotDays * DAY_MS
    const toCompress: Episode[] = [
      ...this.storage.listHotEpisodesOlderThan(
        hotCutoff,
        ["message", "tool_event", "note", "query"],
        5000,
      ),
      ...this.storage.listHotEpisodesOlderThan(snapCutoff, ["compaction_snapshot"], 1000),
    ]
    if (!dryRun) {
      for (const ep of toCompress) {
        const blob = gzipSync(Buffer.from(ep.content, "utf8"))
        this.storage.markEpisodeCompressed(ep.id, blob, ep.content.slice(0, 200))
      }
    }
    compressed = toCompress.length

    // -- tier 2: warm -> cold (export + remove) ------------------------------
    // coldDays: -1 = keep warm forever; 0 = export immediately; >0 = days
    if (r.coldDays >= 0) {
      const coldCutoff = now - r.coldDays * DAY_MS
      const toCold = this.storage.listCompressedEpisodesOlderThan(coldCutoff, 5000)
      backupRows("episode", toCold)
      if (!dryRun && toCold.length > 0) {
        this.storage.deleteEpisodes(toCold.map((e) => e.id))
      }
      coldExported = toCold.length
    }

    // -- memories: forgetting-curve eviction ----------------------------------
    if (r.evictThreshold > 0) {
      const cutoff = now - r.protectRecentDays * DAY_MS
      const all = this.storage.listEvictableMemories(cutoff)
      const candidates = all.filter((m) => effectiveScore(m, now) < r.evictThreshold)
      // quota pressure: also evict the weakest memories even above threshold
      if (escalate) {
        const chosen = new Set(candidates.map((m) => m.id))
        const rest = all
          .filter((m) => !chosen.has(m.id))
          .sort((a, b) => effectiveScore(a, now) - effectiveScore(b, now))
        candidates.push(...rest.slice(0, 100))
      }
      backupRows("memory", candidates)
      if (!dryRun) {
        for (const m of candidates) this.storage.deleteMemory(m.id)
      }
      evicted = candidates.length
    }

    // -- memories: activity logs are not memories -----------------------------
    // A memory mined from a tool_event episode ("Command executed: ...",
    // "Files changed: ...") mirrors the agent's own work. The episode
    // archive keeps the same information losslessly, and measured on a
    // real store 73% of these memories were never read even once - they
    // only diluted the candidate pool.
    //
    // They are evicted regardless of age and score: their value never
    // grows with time, so the forgetting curve does not apply. Pinned
    // memories are never touched, and the backup export still runs.
    const activityLogs = this.storage.listActivityLogMemories()
    if (activityLogs.length > 0) {
      backupRows("activity-log-memory", activityLogs)
      if (!dryRun) {
        for (const m of activityLogs) this.storage.deleteMemory(m.id)
      }
      evicted += activityLogs.length
      activityLogsEvicted = activityLogs.length
    }

    // -- tier 3: quota enforcement — export coldest warm episodes -------------
    if (r.maxStorageMb > 0 && !dryRun) {
      this.storage.vacuum()
      while (overQuota()) {
        const batch = this.storage.listCompressedEpisodesOlderThan(Number.MAX_SAFE_INTEGER, 200)
        if (batch.length === 0) break // nothing left to export
        backupRows("episode", batch)
        this.storage.deleteEpisodes(batch.map((e) => e.id))
        coldExported += batch.length
        this.storage.vacuum()
      }
    }

    const changed = compressed + coldExported + evicted > 0
    if (!dryRun && changed) this.storage.vacuum()
    flushBackup()

    // -- metrics retention: keep the same hot window as episodes --------------
    // Latency samples follow the hot window; counter events are the
    // long-term evidence (zero-hit trend, extraction outcomes) and follow
    // the cold window (coldDays = -1 keeps them forever).
    const counterCutoff = r.coldDays >= 0 ? now - r.coldDays * DAY_MS : 0
    const metricsPruned = dryRun
      ? 0
      : this.storage.deleteMetricsOlderThan(now - r.hotDays * DAY_MS, counterCutoff, [
          ...COUNTER_EVENTS,
        ])

    // retention activity counters: the GC history itself is evidence
    if (!dryRun) {
      this.storage.recordMetric("gc:compressed", compressed)
      this.storage.recordMetric("gc:coldExported", coldExported)
      this.storage.recordMetric("gc:evicted", evicted)
      this.storage.recordMetric("gc:activityLogs", activityLogsEvicted)
      this.storage.recordMetric("gc:metricsPruned", metricsPruned)
    }

    return {
      dryRun,
      beforeMb: before / (1024 * 1024),
      afterMb: this.storage.sizeBytes() / (1024 * 1024),
      compressed,
      coldExported,
      evictedMemories: evicted,
      activityLogsEvicted,
      metricsPruned,
      backupFile: backupFile && existsSync(backupFile) ? backupFile : null,
      vacuumed: !dryRun && changed,
    }
  }
}

/**
 * Effective score: importance × recency decay (90-day half-life) × usage.
 * Frequently accessed memories stay alive indefinitely ("frequent use
 * grants immortality"); never-accessed ones still get base credit (0.5)
 * so recency dominates.
 */
export function effectiveScore(m: Memory, now: number): number {
  const ageDays = Math.max(0, (now - m.updatedAt) / DAY_MS)
  const recency = 0.5 ** (ageDays / 90)
  return m.importance * recency * (0.5 + Math.log1p(m.accessCount))
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}
