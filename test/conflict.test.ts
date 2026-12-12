import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { detectCooccurringConflicts } from "../src/core/similarity.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-conflict-"))
})

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("conflict detection & resolution", () => {
  it("save returns conflicts for similar memories of same type", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
    })
    const result = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
    })
    expect(result.conflicts.length).toBeGreaterThan(0)
    expect(result.conflicts[0]!.content).toContain("Memcached")
  })

  it("no conflicts for different types or unrelated content", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
    })
    const unrelated = p.memories.save({
      namespace: "global",
      type: "preference",
      content: "编辑器使用深色主题和等宽字体",
    })
    expect(unrelated.conflicts).toHaveLength(0)
  })

  it("resolve keep-new supersedes the old memory", () => {
    const p = makeGeoplana()
    const oldM = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached",
    }).memory
    const newM = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey",
    }).memory
    const out = p.memories.resolve({ newId: newM.id, oldId: oldM.id, action: "keep-new" })
    expect(out.action).toBe("keep-new")
    expect(p.memories.get(oldM.id)!.supersededBy).toBe(newM.id)
    // old excluded from default listing, new stays
    const listed = p.memories.list({ namespaces: ["global"] })
    expect(listed.map((m) => m.id)).toEqual([newM.id])
  })

  it("resolve keep-old deletes the new memory", () => {
    const p = makeGeoplana()
    const oldM = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached",
    }).memory
    const newM = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey",
    }).memory
    p.memories.resolve({ newId: newM.id, oldId: oldM.id, action: "keep-old" })
    expect(p.memories.get(newM.id)).toBeNull()
    expect(p.memories.get(oldM.id)!.supersededBy).toBeNull()
  })

  it("resolve keep-both leaves both active", () => {
    const p = makeGeoplana()
    const a = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "前端框架使用 React",
    }).memory
    const b = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "前端框架使用 Vue",
    }).memory
    p.memories.resolve({ newId: b.id, oldId: a.id, action: "keep-both" })
    expect(p.memories.list({ namespaces: ["global"] })).toHaveLength(2)
  })

  it("keep-both records a suppression ledger on both memories", () => {
    const p = makeGeoplana()
    const a = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
    }).memory
    const b = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
    }).memory
    p.memories.resolve({ newId: b.id, oldId: a.id, action: "keep-both" })
    const a2 = p.memories.get(a.id)!
    const b2 = p.memories.get(b.id)!
    expect(a2.metadata.conflictSilencedWith).toContain(b.id)
    expect(b2.metadata.conflictSilencedWith).toContain(a.id)
    // both detectors skip the adjudicated pair from now on
    expect(detectCooccurringConflicts([a2, b2]).size).toBe(0)
  })

  it("suppression is pair-level: a new similar memory is still reported", () => {
    const p = makeGeoplana()
    const a = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
    }).memory
    const b = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
    }).memory
    p.memories.resolve({ newId: b.id, oldId: a.id, action: "keep-both" })
    // a third, never-adjudicated claim against the same neighborhood
    const c = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Redis Cluster，扩展更灵活",
    })
    expect(c.conflicts.length).toBeGreaterThan(0)
  })

  it("resolve throws for unknown ids", () => {
    const p = makeGeoplana()
    expect(() => p.memories.resolve({ newId: "nope", oldId: "nope", action: "keep-new" })).toThrow(
      /not found/,
    )
  })

  it("stats reports never-accessed memories (usage assurance metric)", () => {
    const p = makeGeoplana()
    const m = p.memories.save({ namespace: "global", type: "fact", content: "一条记录" }).memory
    expect(p.retention.stats().neverAccessed).toBe(1)
    p.memories.get(m.id) // read it -> access_count = 1
    expect(p.retention.stats().neverAccessed).toBe(0)
  })
})
