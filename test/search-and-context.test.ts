import { describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { SearchService } from "../src/core/search-service.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("SearchService", () => {
  it("finds CJK content via trigram FTS", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "日志方案最终确定为结构化输出，理由是检索最方便",
    })
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "前端框架使用 Svelte 5",
    })
    const hits = p.search.search({ query: "日志方案 结构化", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("结构化")
  })

  it("searches both layers and marks the source layer", () => {
    const p = makeGeoplana()
    p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: 关于向量数据库的讨论记录在这里",
      metadata: {},
      extract: false,
    })
    const hits = p.search.search({ query: "向量数据库" })
    expect(hits.some((h) => h.layer === "episode")).toBe(true)
  })

  it("respects namespace filters", () => {
    const p = makeGeoplana()
    p.memories.save({ namespace: "project:/a", type: "fact", content: "项目甲的技术栈说明文档" })
    p.memories.save({ namespace: "project:/b", type: "fact", content: "项目乙的技术栈说明文档" })
    const hits = p.search.search({
      query: "技术栈",
      namespaces: ["project:/a"],
      includeEpisodes: false,
    })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.memory!.namespace).toBe("project:/a")
  })

  it("excludes superseded memories by default", () => {
    const p = makeGeoplana()
    const old = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "旧方案使用文件存储配置",
    })
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "新方案改为环境变量配置",
      supersedes: old.memory.id,
    })
    const hits = p.search.search({ query: "文件存储", includeEpisodes: false })
    expect(hits.map((h) => h.id)).not.toContain(old.memory.id)
    const withOld = p.search.search({
      query: "文件存储",
      includeEpisodes: false,
      includeSuperseded: true,
    })
    expect(withOld.map((h) => h.id)).toContain(old.memory.id)
  })
})

describe("ContextService", () => {
  it("builds a bundle with pinned memories and recent decisions", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "接口必须使用 JSON 返回",
      pinned: true,
      importance: 0.9,
    })
    p.memories.save({
      namespace: "project:/repo",
      type: "decision",
      content: "选择了 Valkey 作为缓存",
      importance: 0.8,
    })
    p.memories.save({
      namespace: "project:/repo",
      type: "fact",
      content: "无关紧要的一条记录",
      importance: 0.1,
    })
    const bundle = p.context.build({ namespaces: ["global", "project:/repo"] })
    expect(bundle.text).toContain("geoplana-memory")
    expect(bundle.text).toContain("接口必须使用 JSON 返回")
    expect(bundle.text).toContain("Valkey")
    expect(bundle.text).not.toContain("无关紧要")
  })

  it("returns empty text when nothing is stored", () => {
    const p = makeGeoplana()
    const bundle = p.context.build({ namespaces: ["global"] })
    expect(bundle.text).toBe("")
    expect(bundle.items).toHaveLength(0)
  })

  it("English stopwords alone do not surface unrelated memories", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "error",
      content: "failed with ConnectionResetError because the warehouse endpoint restarted",
    })
    // every content token here is a stopword for this memory except none:
    // previously "the" trigram-matched everything and produced false positives
    const noise = p.search.search({
      query: "what are the quoting conventions",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(noise).toHaveLength(0)
    // real terms still find the memory
    const real = p.search.search({
      query: "warehouse endpoint restarted",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(real).toHaveLength(1)
    // stopword-heavy natural query still retrieves via content terms
    const natural = p.search.search({
      query: "why did the connection fail with an error",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(natural.length).toBeGreaterThan(0)
  })

  it("ranks full-coverage memories above high-importance partial matches", () => {
    const p = makeGeoplana()
    // matches only one query token but has high importance
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "cache invalidation strategy settled for the session store",
      importance: 0.9,
    })
    // covers the whole query at default importance
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "cache layer uses valkey for session data",
      importance: 0.5,
    })
    const hits = p.search.search({
      query: "cache layer valkey session data",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(hits).toHaveLength(2)
    expect(hits[0]!.memory!.content).toContain("valkey")
  })

  it("marks only surfaced hits as accessed, not the whole candidate pool", () => {
    const p = makeGeoplana()
    const a = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "deploy runbook covers rollback steps",
      importance: 0.9,
    })
    const b = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "deploy runbook appendix with extra rollback notes",
      importance: 0.1,
    })
    const hits = p.search.search({
      query: "deploy runbook rollback",
      namespaces: ["global"],
      limit: 1,
      includeEpisodes: false,
    })
    expect(hits).toHaveLength(1)
    // storage.getMemory does not touch; memories.get would bump access_count
    const surfaced = p.storage.getMemory(hits[0]!.id)!
    expect(surfaced.accessCount).toBeGreaterThanOrEqual(1)
    const notSurfaced = p.storage.getMemory(
      hits[0]!.id === a.memory.id ? b.memory.id : a.memory.id,
    )!
    expect(notSurfaced.accessCount).toBe(0)
  })

  it("tag filter over-fetches so tagged matches are not under-filled", () => {
    const p = makeGeoplana()
    for (let i = 0; i < 5; i++) {
      p.memories.save({
        namespace: "global",
        type: "fact",
        content: `runbook chapter ${i} covers deploy rollback`,
        importance: 0.9 - i * 0.1,
      })
    }
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "runbook appendix covers deploy rollback",
      tags: ["keep"],
      importance: 0.1,
    })
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "runbook glossary covers deploy rollback",
      tags: ["keep"],
      importance: 0.05,
    })
    const hits = p.search.search({
      query: "runbook deploy rollback",
      namespaces: ["global"],
      tags: ["keep"],
      limit: 2,
      includeEpisodes: false,
    })
    expect(hits).toHaveLength(2)
    expect(hits.every((h) => h.memory!.tags.includes("keep"))).toBe(true)
  })

  it("short CJK terms supplement FTS matches instead of vetoing them", () => {
    const p = makeGeoplana()
    // has the long query tokens but deliberately NOT the 2-char term 错误
    const target = p.memories.save({
      namespace: "global",
      type: "error",
      content: "citty rejected --version because the root meta missed the version field",
    })
    // has only the short term
    p.memories.save({
      namespace: "global",
      type: "error",
      content: "解析阶段抛出的配置错误记录",
    })
    const hits = p.search.search({
      query: "citty version 错误",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    // before the fix the mandatory LIKE %错误% vetoed the citty match
    expect(hits.length).toBeGreaterThanOrEqual(1)
    // bm25-ranked FTS match outranks the LIKE-only supplement
    expect(hits[0]!.id).toBe(target.memory.id)
    // all-short query still resolves through the LIKE fallback
    const shortOnly = p.search.search({
      query: "错误",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(shortOnly.length).toBeGreaterThanOrEqual(1)
    expect(shortOnly.some((h) => h.memory!.content.includes("配置错误"))).toBe(true)
  })

  it("episode layer: short terms supplement FTS matches too", () => {
    const p = makeGeoplana()
    p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: citty --version 问题排查讨论",
      metadata: {},
      extract: false,
    })
    const hits = p.search.search({ query: "citty 错误" })
    expect(hits.some((h) => h.layer === "episode" && h.episode!.content.includes("citty"))).toBe(
      true,
    )
  })

  it("recalls cross-language content through concept expansion", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "数据库连接池上限固定为 20，超过后请求排队等待",
    })
    const hits = p.search.search({
      query: "database connection pool limit",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("连接池")
  })

  it("ranks literal matches above expansion-only matches", () => {
    const p = makeGeoplana()
    // matches the query term literally
    const literal = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "cache warming runs before the deploy starts",
    })
    // only reachable through the expansion of "cache" -> 缓存
    const expanded = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "缓存预热在发布前执行",
    })
    const hits = p.search.search({
      query: "cache warming",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThanOrEqual(2)
    expect(hits[0]!.id).toBe(literal.memory.id)
    expect(hits.some((h) => h.id === expanded.memory.id)).toBe(true)
  })

  it("can disable expansion explicitly", () => {
    const storage = new SqliteStorage(openMemoryDatabase())
    const p = new Geoplana(storage)
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "数据库连接池上限固定为 20",
    })
    const plain = new SearchService(storage, { expansion: false })
    const hits = plain.search({
      query: "database connection pool limit",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(hits).toHaveLength(0)
  })

  it("does not expand unrelated queries into noise", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "cache warming runs before the deploy starts",
    })
    const hits = p.search.search({
      query: "quantum zebra blockchain",
      namespaces: ["global"],
      includeEpisodes: false,
    })
    expect(hits).toHaveLength(0)
  })
})
