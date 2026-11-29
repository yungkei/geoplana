import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { effectiveScore } from "../src/core/retention-service.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

/** raw db handle for test-only backdating (tests use the concrete engine) */
function rawDb(p: Geoplana) {
  return (p.storage as SqliteStorage).db
}

import type { Config } from "../src/config.js"
import type { Memory } from "../src/types.js"

const DAY = 86_400_000

let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "geoplana-retention-"))
  process.env.GEOPLANA_HOME = home
})

function makeGeoplana(retention?: Partial<Config["retention"]>): Geoplana {
  const config = retention ? ({ retention } as Config) : undefined
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), config)
}

function captureAndBackdate(p: Geoplana, content: string, ageDays: number): string {
  const result = p.capture.capture({
    namespace: "session:s1",
    kind: "message",
    content,
    metadata: {},
    extract: false,
  })!
  rawDb(p)
    .prepare(`UPDATE episodes SET created_at = ? WHERE id = ?`)
    .run(Date.now() - ageDays * DAY, result.episode.id)
  return result.episode.id
}

describe("RetentionService", () => {
  it("compresses hot episodes past the hot window (warm tier)", () => {
    const p = makeGeoplana({ coldDays: -1 })
    const id = captureAndBackdate(p, `一条很重要的旧对话内容 ${"x".repeat(500)}`, 40)
    const report = p.retention.gc()
    expect(report.compressed).toBe(1)

    const ep = p.storage.getEpisode(id)!
    expect(ep.compressed).toBe(true)
    expect(ep.content).toContain("一条很重要的旧对话内容") // transparent decompress
    expect(ep.digest).not.toBeNull()

    // compressed episodes leave the FTS index
    const hits = p.storage.searchEpisodes("旧对话内容", { limit: 10 })
    expect(hits.map((h) => h.id)).not.toContain(id)

    // recent episodes stay hot
    const fresh = captureAndBackdate(p, "新内容", 1)
    const ep2 = p.storage.getEpisode(fresh)!
    expect(ep2.compressed).toBe(false)
  })

  it("coldDays: 0 exports immediately after compression (minimal DB mode)", () => {
    const p = makeGeoplana({ hotDays: 30, coldDays: 0 })
    const id = captureAndBackdate(p, `很快进入冷归档的内容 ${"w".repeat(300)}`, 40)
    const report = p.retention.gc()
    expect(report.compressed).toBe(1)
    expect(report.coldExported).toBe(1) // no warm dwell time at all
    expect(p.storage.getEpisode(id)).toBeNull()
    expect(report.backupFile).not.toBeNull()
  })

  it("exports warm episodes past coldDays and backs them up", () => {
    const p = makeGeoplana({ hotDays: 30, coldDays: 60 })
    const id = captureAndBackdate(p, `很久以前的对话 ${"y".repeat(300)}`, 100)
    const report = p.retention.gc()
    expect(report.coldExported).toBe(1)
    expect(report.backupFile).not.toBeNull()
    expect(existsSync(report.backupFile!)).toBe(true)
    expect(p.storage.getEpisode(id)).toBeNull()
  })

  it("evicts stale low-score memories but protects pinned ones", () => {
    const p = makeGeoplana({ evictThreshold: 0.05, protectRecentDays: 14 })
    const stale = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "无关紧要且无人访问的记录",
      importance: 0.1,
    }).memory
    const pinned = p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "永远重要的约定",
      pinned: true,
      importance: 0.1,
    }).memory
    // backdate both beyond the protection window (1 year)
    rawDb(p)
      .prepare(`UPDATE memories SET updated_at = ? WHERE id IN (?, ?)`)
      .run(Date.now() - 365 * DAY, stale.id, pinned.id)

    const report = p.retention.gc()
    expect(report.evictedMemories).toBe(1)
    expect(p.memories.get(stale.id)).toBeNull()
    expect(p.memories.get(pinned.id)).not.toBeNull()
  })

  it("enforces the storage quota by exporting the coldest episodes", () => {
    // tiny quota: 100 KB
    const p = makeGeoplana({
      hotDays: 0,
      coldDays: -1,
      maxStorageMb: 0.1,
      evictThreshold: 0,
    })
    for (let i = 0; i < 30; i++) {
      captureAndBackdate(p, `配额测试 ${i} ${"z".repeat(5000)}`, 10 + i)
    }
    const report = p.retention.gc()
    expect(report.afterMb).toBeLessThan(report.beforeMb)
    // quota pressure exported everything compressed to cold archive
    const stats = p.retention.stats()
    expect(stats.episodes).toBe(0)
    expect(report.backupFile).not.toBeNull()
  })

  it("dry-run reports without changing anything", () => {
    const p = makeGeoplana({ coldDays: -1 })
    captureAndBackdate(p, "将被压缩的内容", 60)
    const report = p.retention.gc({ dryRun: true })
    expect(report.compressed).toBe(1)
    const stats = p.retention.stats()
    expect(stats.compressedEpisodes).toBe(0) // untouched
  })

  it("effectiveScore keeps frequently accessed old memories alive", () => {
    const now = Date.now()
    const base = {
      namespace: "g",
      type: "fact" as const,
      content: "x",
      summary: null,
      tags: [],
      metadata: {},
      pinned: false,
      supersededBy: null,
      sourceEpisodeId: null,
      contentHash: "h",
      createdAt: now,
      lastAccessedAt: null,
    }
    const oldHot: Memory = {
      ...base,
      id: "a",
      importance: 0.8,
      accessCount: 200,
      updatedAt: now - 300 * DAY,
    }
    const oldCold: Memory = {
      ...base,
      id: "b",
      importance: 0.2,
      accessCount: 0,
      updatedAt: now - 300 * DAY,
    }
    expect(effectiveScore(oldHot, now)).toBeGreaterThan(0.02)
    expect(effectiveScore(oldCold, now)).toBeLessThan(0.02)
  })
})
