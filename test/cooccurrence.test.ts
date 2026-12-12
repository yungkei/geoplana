import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { detectCooccurringConflicts, overlapCoefficient, shingles } from "../src/core/similarity.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-cooc-"))
})

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("read-time co-occurrence annotation", () => {
  it("overlap coefficient on shingles", () => {
    const a = shingles("缓存方案确定为 Memcached")
    const b = shingles("缓存方案确定为 Valkey")
    const c = shingles("编辑器使用深色主题")
    expect(overlapCoefficient(a, b)).toBeGreaterThan(0.4)
    expect(overlapCoefficient(a, c)).toBeLessThan(0.25)
  })

  it("context bundle flags co-surfacing conflicting decisions", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
      importance: 0.9,
    })
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
      importance: 0.9,
    })
    const bundle = p.context.build({ namespaces: ["global"] })
    expect(bundle.text).toContain("⚠️ possible conflict")
    const flagged = bundle.items.filter((i) => i.possibleConflictWith)
    expect(flagged).toHaveLength(2)
    expect(flagged[0]!.possibleConflictWith![0]).toBe(flagged[1]!.id)
  })

  it("does not flag unrelated or different-type memories", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey",
      importance: 0.9,
    })
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "代码风格统一使用单引号",
      importance: 0.9,
    })
    // same-slot-looking but facts, not single-slot types
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "前端框架使用 React",
      importance: 0.9,
    })
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "前端框架使用 Vue",
      importance: 0.9,
    })
    const bundle = p.context.build({ namespaces: ["global"] })
    expect(bundle.text).not.toContain("⚠️")
    expect(bundle.items.every((i) => !i.possibleConflictWith)).toBe(true)
  })

  it("search hits carry possibleConflictWith for co-surfacing pairs", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
    })
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
    })
    const hits = p.search.search({ query: "缓存方案", includeEpisodes: false })
    expect(hits).toHaveLength(2)
    expect(hits[0]!.possibleConflictWith).toBeDefined()
    expect(hits[1]!.possibleConflictWith).toBeDefined()
  })

  it("detector ignores cross-namespace pairs", () => {
    const p = makeGeoplana()
    const a = p.memories.save({
      namespace: "project:/a",
      type: "decision",
      content: "打包工具确定为 esbuild",
    }).memory
    const b = p.memories.save({
      namespace: "project:/b",
      type: "decision",
      content: "打包工具确定为 rollup",
    }).memory
    const conflicts = detectCooccurringConflicts([a, b])
    expect(conflicts.size).toBe(0)
  })

  it("adjudicated keep-both pairs are never flagged again", () => {
    const p = makeGeoplana()
    const a = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
      importance: 0.9,
    }).memory
    const b = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
      importance: 0.9,
    }).memory
    p.memories.resolve({ newId: b.id, oldId: a.id, action: "keep-both" })
    const bundle = p.context.build({ namespaces: ["global"] })
    expect(bundle.text).not.toContain("⚠️")
    expect(bundle.items.every((i) => !i.possibleConflictWith)).toBe(true)
    // no nag, no disturbance metric either
    expect(p.storage.metricsSince(Date.now() - 60_000, "conflict:read-flag")).toHaveLength(0)
  })

  it("records the read-flag metric when a pair is flagged", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
      importance: 0.9,
    })
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
      importance: 0.9,
    })
    p.context.build({ namespaces: ["global"] })
    expect(
      p.storage.metricsSince(Date.now() - 60_000, "conflict:read-flag").length,
    ).toBeGreaterThan(0)
  })
})
