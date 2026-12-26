// Tests for closing context gaps: remote antecedent window, pronoun/polarity
// gates, logicalId/slotKey read dedup, context-fit slot competition and setup guidance.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { ConfigSchema } from "../src/config.js"
import { Geoplana } from "../src/core/geoplana.js"
import { applyRecallPolicy } from "../src/core/recall-policy.js"
import { MEMORY_PROTOCOL } from "../src/hooks/install.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Memory, SearchHit } from "../src/types.js"

const PROJECT = "D:/workspace/repo"
const PROJECT_NS = `project:${PROJECT}`

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-ctx-pipe-"))
})

function makeGeoplana(overrides: Record<string, unknown> = {}): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), ConfigSchema.parse(overrides))
}

describe("consolidate remote antecedent window", () => {
  it("includes early referent episodes older than the near window", () => {
    const p = makeGeoplana()
    // seed an early referent episode far back in session history
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 前面提过本地数据库用 ZephyrRemoteDB 替代旧存储，因为单机维护简单",
      metadata: { role: "user", projectDir: PROJECT },
      extract: false,
    })
    // 20 filler turns push it outside the last-12 near window
    for (let i = 0; i < 20; i++) {
      p.capture.capture({
        namespace: "session:s1",
        sessionId: "s1",
        kind: "message",
        content: `user: 无关的日常讨论编号 ${i} 今天处理了点别的事情`,
        metadata: { role: "user", projectDir: PROJECT },
        extract: false,
      })
    }
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 就用刚才提过的那个 ZephyrRemoteDB 数据库方案吧",
      metadata: { role: "user", projectDir: PROJECT },
      extract: false,
    })

    const pkt = p.ump.consolidate({ sessionId: "s1", windowSize: 12 })
    const hasEarly = pkt.window.some((w) => w.text.includes("ZephyrRemoteDB 替代旧存储"))
    expect(hasEarly).toBe(true)
    // chronological order maintained
    const times = pkt.window.map((w) => w.createdAt)
    expect([...times].sort((a, b) => a - b)).toEqual(times)
    p.close()
  })
})

describe("UmpService pronoun and polarity hard gates", () => {
  it("rejects statements still containing unbound pronoun phrases", () => {
    const p = makeGeoplana()
    const res = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 把那个方案改为 Memcached",
      metadata: { role: "user", projectDir: PROJECT },
      extract: false,
    })!
    const r = p.ump.apply({
      umpVersion: "0.1",
      batchId: "pron-1",
      ops: [
        {
          op: "ADD",
          record: {
            kind: "decision",
            statement: "把那个方案改为 Memcached",
            provenance: {
              sourceEpisodeIds: [res.episode.id],
              actor: "user",
              verbatimAnchor: "把那个方案改为 Memcached",
            },
          },
        },
      ],
    })
    expect(r.rejected).toBe(1)
    expect(r.results![0]!.reasonCode).toBe("unresolved-pronoun")
    expect(p.memories.list({ limit: 10 })).toHaveLength(0)
    p.close()
  })

  it("rejects negation flips and polarity mismatches", () => {
    const p = makeGeoplana()
    const res = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 先别用 Memcached，继续用 Valkey 吧",
      metadata: { role: "user", projectDir: PROJECT },
      extract: false,
    })!
    const base = {
      provenance: {
        sourceEpisodeIds: [res.episode.id],
        actor: "user" as const,
        verbatimAnchor: "先别用 Memcached",
      },
    }
    // anchor is a prohibition but statement drops all negation
    const flip = p.ump.apply({
      umpVersion: "0.1",
      batchId: "pol-flip",
      ops: [
        {
          op: "ADD",
          record: {
            kind: "decision",
            statement: "缓存层改用 Memcached 作为默认",
            ...base,
          },
        },
      ],
    })
    expect(flip.results![0]!.reasonCode).toBe("polarity-flip")

    // explicit polarity=negate without negation in statement
    const mismatch = p.ump.apply({
      umpVersion: "0.1",
      batchId: "pol-mm",
      ops: [
        {
          op: "ADD",
          record: {
            kind: "rule",
            statement: "缓存层采用 Memcached 作为后端",
            context: { polarity: "negate" },
            ...base,
          },
        },
      ],
    })
    expect(mismatch.results![0]!.reasonCode).toBe("polarity-mismatch")

    // proper negation preserved passes
    const ok = p.ump.apply({
      umpVersion: "0.1",
      batchId: "pol-ok",
      ops: [
        {
          op: "ADD",
          record: {
            kind: "rule",
            statement: "缓存层不要使用 Memcached",
            context: { polarity: "negate" },
            ...base,
          },
        },
      ],
    })
    expect(ok.applied).toBe(1)
    p.close()
  })
})

describe("read dedup and context-fit slot competition", () => {
  const toHit = (m: Memory, score: number): SearchHit => ({
    layer: "memory",
    id: m.id,
    score,
    snippet: m.content,
    memory: m,
    branch: "fts",
    expansionOnly: false,
  })

  it("deduplicates by logicalId keeping highest revision", () => {
    const p = makeGeoplana()
    const v1 = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存引擎默认用 LegacyA",
      metadata: { logicalId: "lg-cache", revision: 1 },
    }).memory
    const v2 = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存引擎默认用 ModernB",
      metadata: { logicalId: "lg-cache", revision: 2 },
    }).memory
    const r = applyRecallPolicy(p.storage, [toHit(v1, 0.5), toHit(v2, 0.4)], {
      config: p.config.recall,
      limit: 3,
      query: "缓存引擎默认",
      evidenceTokens: ["缓存引擎"],
    })
    expect(r.map((h) => h.id)).toEqual([v2.id])
    p.close()
  })

  it("lets bounded context-fit decide same-slotKey winner after evidence gate", () => {
    const p = makeGeoplana({ contextFitBoost: 0.15 })
    const local = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "本地低内存环境缓存引擎用 LocalChoice",
      metadata: { slotKey: "cache-eng", contextCues: ["8G", "低内存"] },
    }).memory
    const cluster = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "集群高并发环境缓存引擎用 ClusterChoice",
      metadata: { slotKey: "cache-eng", contextCues: ["集群", "高并发"] },
    }).memory
    // raw score of cluster is slightly higher (0.10 vs 0.095), but local fits
    // the "本地 8G 低内存" query cues far better -> tilted local wins the slot
    const r = applyRecallPolicy(p.storage, [toHit(cluster, 0.1), toHit(local, 0.095)], {
      config: p.config.recall,
      limit: 3,
      query: "本地 8G 低内存 缓存引擎",
      evidenceTokens: ["本地", "8G", "低内存"],
    })
    expect(r.map((h) => h.id)).toEqual([local.id])
    p.close()
  })
})

describe("setup guidance includes UMP consolidation contract", () => {
  it("MEMORY_PROTOCOL tells agent when to use consolidate/apply without double-writing", () => {
    expect(MEMORY_PROTOCOL).toContain("memory_consolidate")
    expect(MEMORY_PROTOCOL).toContain("memory_apply")
    expect(MEMORY_PROTOCOL).toContain("SUPERSEDE")
    expect(MEMORY_PROTOCOL).toContain("ONE write path per decision")
    // English-only instruction block (em dashes are fine; no CJK text)
    expect(/\p{Script=Han}/u.test(MEMORY_PROTOCOL)).toBe(false)
  })
})
