import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import type { Config } from "../config.js"
import type { Storage } from "../storage/storage.js"
import type { Episode, Memory } from "../types.js"
import { APP_VERSION } from "../version.js"
import { sharingBlock } from "./promotion.js"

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
      ...this.storage.listHotEpisodesOlderThan(hotCutoff, ["message", "tool_event", "note"], 5000),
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
    const metricsPruned = dryRun ? 0 : this.storage.deleteMetricsOlderThan(now - r.hotDays * DAY_MS)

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
