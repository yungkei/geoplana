// Evidence layer: the query log, outcome attribution, feedback counters,
// and the quality report computed from them. Without this evidence the
// recall quality could only be asserted anecdotally.
import { describe, expect, it } from "vitest"
import type { Config } from "../src/config.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(config?: Partial<Config>): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), config as Config | undefined)
}

function queryEpisodes(p: Geoplana) {
  return p.storage.listEpisodes({ kind: "query", limit: 100 })
}

describe("query log", () => {
  it("records every search as a query episode with branch-tagged hits", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always use strict mode in tests",
      importance: 0.7,
    }).memory
    const hits = p.search.search({
      query: "should tests run in strict mode",
      namespaces: ["global"],
      limit: 3,
      includeEpisodes: false,
      sessionId: "s1",
    })
    expect(hits.length).toBeGreaterThan(0)

    const logs = queryEpisodes(p)
    expect(logs.length).toBe(1)
    const log = logs[0]!
    expect(log.kind).toBe("query")
    expect(log.content).toContain("package manager")
    expect(log.sessionId).toBe("s1")
    expect(log.metadata.namespaces).toEqual(["global"])
    expect(log.metadata.hitCount).toBe(hits.length)
    const logged = (log.metadata.hits as Array<{ id: string; branch: string; rank: number }>)[0]!
    expect(logged.id).toBe(saved.id)
    expect(logged.branch).toBe("fts")
    expect(logged.rank).toBe(1)
  })

  it("identical queries are separate evidence samples, not deduped", () => {
    const p = makeGeoplana()
    const query = "a repeated question about typescript config"
    p.search.search({ query, limit: 3, includeEpisodes: false })
    p.search.search({ query, limit: 3, includeEpisodes: false })
    expect(queryEpisodes(p).length).toBe(2)
  })

  it("strips <private> segments and stores nothing when fully private", () => {
    const p = makeGeoplana()
    p.search.search({
      query: "which tool <private>my secret api key</private> should be used",
      limit: 3,
      includeEpisodes: false,
    })
    const partial = queryEpisodes(p)
    expect(partial.length).toBe(1)
    expect(partial[0]!.content).not.toContain("my secret api key")
    expect(partial[0]!.content).toContain("which tool")

    p.search.search({
      query: "<private>entirely private question</private>",
      limit: 3,
      includeEpisodes: false,
    })
    expect(queryEpisodes(p).length).toBe(1)
  })

  it("can be disabled via metrics.queryLog", () => {
    const p = makeGeoplana({ metrics: { queryLog: false } } as Config)
    p.search.search({ query: "anything at all", limit: 3, includeEpisodes: false })
    expect(queryEpisodes(p).length).toBe(0)
  })

  it("query episodes never surface in archive search", () => {
    const p = makeGeoplana()
    p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: the deploy pipeline uses scripted rollout steps",
    })
    // this query's own text matches the message above; the query episode
    // must not appear as a hit
    const hits = p.search.search({
      query: "scripted rollout steps",
      limit: 5,
      includeEpisodes: true,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every((h) => h.episode?.kind !== "query")).toBe(true)
  })
})

describe("branch tags", () => {
  it("tags LIKE-branch hits so the fallback contribution is measurable", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "钩子必须在会话结束时执行",
      importance: 0.7,
    })
    const hits = p.search.search({
      query: "这个钩子应该什么时候触发",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.branch).toBe("like")
  })
})

describe("outcome attribution and feedback", () => {
  it("useful feedback credits the search with the rank the memory had", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always use strict mode in tests",
      importance: 0.7,
    }).memory
    const hits = p.search.search({
      query: "should tests run in strict mode",
      namespaces: ["global"],
      limit: 3,
      includeEpisodes: false,
    })
    const rank = hits.findIndex((h) => h.id === saved.id) + 1
    expect(rank).toBeGreaterThan(0)

    const result = p.memories.feedback({ id: saved.id, useful: true })
    expect(result.creditedRank).toBe(rank)
    expect(result.memory.metadata.feedbackUseful).toBe(1)

    const used = p.storage.metricsSince(Date.now() - 60_000, "recall:used")
    expect(used.length).toBe(1)
    expect(used[0]!.durationMs).toBe(rank)
    const useful = p.storage.metricsSince(Date.now() - 60_000, "feedback:useful")
    expect(useful.length).toBe(1)
  })

  it("useless feedback only counts, it never credits a search", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a fact about nothing important at all",
      importance: 0.3,
    }).memory
    p.search.search({ query: "nothing important", limit: 3, includeEpisodes: false })
    const result = p.memories.feedback({ id: saved.id, useful: false })
    expect(result.creditedRank).toBeNull()
    expect(result.memory.metadata.feedbackUseless).toBe(1)
    expect(p.storage.metricsSince(Date.now() - 60_000, "recall:used").length).toBe(0)
  })

  it("a deliberate memory_get after a search counts as implicit use", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always use strict mode in tests",
      importance: 0.7,
    }).memory
    p.search.search({
      query: "should tests run in strict mode",
      namespaces: ["global"],
      limit: 3,
      includeEpisodes: false,
    })
    p.memories.get(saved.id)
    const used = p.storage.metricsSince(Date.now() - 60_000, "recall:used")
    expect(used.length).toBe(1)
  })
})

describe("unfiltered over-fetch", () => {
  // Measured failure: without a namespace filter a broad FTS pool crowded
  // the target out of a limit*2 candidate window, and the unfiltered recall
  // collapsed from 8/8 to 5/8 on a real store.
  it("widens the candidate window when no namespace filter is given", () => {
    const p = makeGeoplana()
    // ten noise memories that match both query tokens twice and carry no
    // value; their bm25 rank is strictly better than the target's, so they
    // occupy the whole limit*2 window of the old code
    for (let i = 0; i < 10; i++) {
      p.memories.save({
        namespace: `session:s${i}`,
        type: "context",
        content: `install setup install setup reference note number ${i}`,
        importance: 0.3,
      })
    }
    const target = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "install setup naming convention",
      importance: 0.9,
    }).memory
    const hits = p.search.search({ query: "install setup", limit: 3, includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.id).toBe(target.id)
  })
})

describe("quality report", () => {
  it("computes zero hits, LIKE contribution and the noise audit from evidence", () => {
    const p = makeGeoplana()
    // d3: durable and shared
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always use strict mode in tests",
      importance: 0.7,
    })
    // d0: never accessed, not durable
    p.memories.save({
      namespace: "session:s1",
      type: "context",
      content: "session-bound context about deploy notes",
      importance: 0.3,
    })
    // one zero-hit search, one LIKE-rescued search
    p.search.search({
      query: "zzqjvx wqkpln nothing matches this at all",
      limit: 3,
      includeEpisodes: false,
    })
    p.search.search({
      query: "这个钩子应该什么时候触发",
      limit: 3,
      includeEpisodes: false,
    })
    // the two-char search above is a zero hit too (no such memory here);
    // add a LIKE-rescued search against a real memory
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "钩子必须在会话结束时执行",
      importance: 0.7,
    })
    p.search.search({ query: "钩子触发时机", limit: 3, includeEpisodes: false })

    const report = p.retention.qualityReport(30)
    expect(report.queryLog.total).toBe(3)
    expect(report.queryLog.zeroHits).toBe(2)
    expect(report.queryLog.likeRescued).toBe(1)
    expect(report.valueAudit.d3).toBe(2)
    expect(report.valueAudit.d0).toBe(1)
  })

  it("reports extraction and promotion counters over the window", () => {
    const p = makeGeoplana()
    p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: 决定使用 PostgreSQL 作为主数据库，这是硬性规定",
      metadata: { role: "user", projectDir: "D:/repo" },
    })
    const report = p.retention.qualityReport(30)
    expect(report.extraction.perExtractor.decisionExtractor ?? 0).toBeGreaterThan(0)
    expect(report.extraction.promoteShared).toBeGreaterThan(0)
  })
})
