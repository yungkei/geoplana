import { describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("MemoryService", () => {
  it("saves and gets a memory", () => {
    const p = makeGeoplana()
    const { memory, merged } = p.memories.save({
      namespace: "global",
      type: "preference",
      content: "用户偏好编辑器开启自动保存",
      importance: 0.8,
    })
    expect(merged).toBe(false)
    const fetched = p.memories.get(memory.id)!
    expect(fetched.content).toBe("用户偏好编辑器开启自动保存")
    expect(fetched.importance).toBe(0.8)
    expect(fetched.accessCount).toBe(1) // get() touches
  })

  it("merges exact duplicates by bumping importance", () => {
    const p = makeGeoplana()
    const first = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "项目使用 yarn 管理依赖",
      importance: 0.5,
    })
    const second = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "  项目使用 yarn 管理依赖 ", // normalization: trim/case
      importance: 0.9,
    })
    expect(second.merged).toBe(true)
    expect(second.memory.id).toBe(first.memory.id)
    expect(second.memory.importance).toBeCloseTo(0.55)
  })

  it("tracks supersession without deleting history", () => {
    const p = makeGeoplana()
    const old = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案：使用 Memcached",
    })
    const next = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案：改用 Valkey",
      supersedes: old.memory.id,
    })
    const oldAfter = p.memories.get(old.memory.id)!
    expect(oldAfter.supersededBy).toBe(next.memory.id)
    // superseded memories excluded from default listing
    const listed = p.memories.list({ namespaces: ["global"] })
    expect(listed.map((m) => m.id)).toEqual([next.memory.id])
    const all = p.memories.list({ namespaces: ["global"], includeSuperseded: true })
    expect(all).toHaveLength(2)
  })

  it("updates and reindexes", () => {
    const p = makeGeoplana()
    const { memory } = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "初始内容关于苹果",
    })
    p.memories.update(memory.id, { content: "更新后关于香蕉的内容" })
    const hits = p.search.search({ query: "香蕉", includeEpisodes: false })
    expect(hits.map((h) => h.id)).toContain(memory.id)
  })
})
