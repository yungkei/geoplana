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

describe("replay fidelity", () => {
  it("records the full search input and the expansion provenance", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always use strict mode in tests",
      importance: 0.7,
    })
    p.search.search({
      query: "should tests run in strict mode",
      namespaces: ["global"],
      types: ["instruction"],
      boostTypes: ["instruction"],
      limit: 3,
      includeEpisodes: false,
      sessionId: "s1",
    })
    const log = queryEpisodes(p)[0]!
    expect(log.metadata.types).toEqual(["instruction"])
    expect(log.metadata.boostTypes).toEqual(["instruction"])
    expect(log.metadata.includeEpisodes).toBe(false)
    expect(log.metadata.limit).toBe(3)
    const expansion = log.metadata.expansion as { on: boolean; added: string[] }
    expect(typeof expansion.on).toBe("boolean")
    expect(Array.isArray(expansion.added)).toBe(true)
    const hit = (log.metadata.hits as Array<{ nsKind: string; expansionOnly: boolean }>)[0]!
    expect(hit.nsKind).toBe("global")
    expect(typeof hit.expansionOnly).toBe("boolean")
  })

  // the measured real case: a Chinese query that only reaches the English
  // memory through the concept table. Every original token is a Chinese
  // bigram the memory cannot contain, so the hit is expansion-only.
  it("marks expansion-rescued hits so the concept table is measurable", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "preference",
      content: "Never store secrets in plain text config files",
      importance: 0.8,
    })
    const hits = p.search.search({
      query: "密钥能不能直接写在配置文件里",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBe(1)
    expect(hits[0]!.expansionOnly).toBe(true)

    const report = p.retention.qualityReport(30)
    expect(report.queryLog.expansionTouched).toBe(1)
    expect(report.queryLog.expansionRescued).toBe(1)
  })

  it("logs the top-20 candidate pool so rerank replay is possible", () => {
    const p = makeGeoplana()
    // more candidates than the surfaced limit, so the pool exceeds the hits.
    // Contents must genuinely differ - near-identical fixtures would be
    // auto-superseded by the write path (overlap >= 0.85) before the search.
    const topics = [
      "install note: package manager choice",
      "install guide: package manager selection",
      "setup steps: package manager default",
      "package manager benchmark results",
      "why the package manager changed",
      "package manager rollback procedure",
      "package manager cache tuning",
      "package manager lockfile policy",
    ]
    for (const content of topics) {
      p.memories.save({ namespace: "global", type: "fact", content, importance: 0.5 })
    }
    p.search.search({ query: "package manager", limit: 3, includeEpisodes: false })
    const log = queryEpisodes(p)[0]!
    const hits = log.metadata.hits as unknown[]
    const candidates = log.metadata.candidates as Array<{
      id: string
      score: number
      rank?: number
    }>
    expect(hits.length).toBe(3)
    // the pool snapshot is wider than the surfaced hits
    expect(candidates.length).toBeGreaterThan(3)
    expect(candidates.length).toBeLessThanOrEqual(20)
    // every candidate carries a score, and the pool is score-ordered
    for (const c of candidates) expect(typeof c.score).toBe("number")
    const scores = candidates.map((c) => c.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
    // candidates have no rank (they are the pre-limit pool, not the result)
    expect(candidates[0]!.rank).toBeUndefined()
  })

  it("counts the namespace-kind share of hits and of top ranks", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always use strict mode in tests",
      importance: 0.7,
    })
    p.memories.save({
      namespace: "session:s1",
      type: "context",
      content: "installs happened yesterday in this session",
      importance: 0.3,
    })
    p.search.search({ query: "installs", limit: 5, includeEpisodes: false })
    const report = p.retention.qualityReport(30)
    expect(report.queryLog.scopeShare.global).toBeGreaterThan(0)
    expect(report.queryLog.scopeShare.session).toBeGreaterThan(0)
    expect(report.queryLog.top1ScopeShare.global + report.queryLog.top1ScopeShare.session).toBe(1)
  })

  it("logs the hit score and the scoring parameter snapshot for replay", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "the metrics endpoint listens on port 9090",
      importance: 0.6,
    })
    p.search.search({
      query: "which port does the metrics endpoint use",
      limit: 3,
      includeEpisodes: false,
    })
    const log = queryEpisodes(p)[0]!
    const hit = (log.metadata.hits as Array<{ score: unknown; rank: number }>)[0]!
    // A: the score at ranking time - the rank margin is only visible with it
    expect(typeof hit.score).toBe("number")
    expect(hit.score).toBeGreaterThan(0)
    // C: the parameter snapshot - a replay after retuning must know which
    // constants produced this ranking
    const params = log.metadata.params as Record<string, unknown>
    expect(params.expansionOnlyPenalty).toBe(0.5)
    expect(params.recencyHalfLifeDays).toBe(30)
    expect(params.fetchCap).toBe(600)
    expect(typeof params.expansion).toBe("boolean")
  })

  it("writes outcomes back onto the query hits that surfaced the memory", () => {
    const p = makeGeoplana()
    const memory = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "ship the audit log in the next release",
      importance: 0.8,
    }).memory
    p.search.search({
      query: "which release ships the audit log",
      limit: 3,
      includeEpisodes: false,
    })
    const logId = queryEpisodes(p)[0]!.id

    // B: a deliberate fetch marks the hit used
    p.memories.get(memory.id)
    let hits = p.storage.getEpisode(logId)!.metadata.hits as Array<Record<string, unknown>>
    expect(hits[0]!.used).toBe(true)

    // useful feedback marks used + useful and credits the rank
    const fb = p.memories.feedback({ id: memory.id, useful: true })
    expect(fb.creditedRank).toBe(1)
    hits = p.storage.getEpisode(logId)!.metadata.hits as Array<Record<string, unknown>>
    expect(hits[0]!.useful).toBe(true)

    const report = p.retention.qualityReport(30)
    expect(report.queryLog.usedQueries).toBe(1)
    expect(report.queryLog.usedRate).toBe(1)
    expect(report.queryLog.labeledQueries).toBe(1)
    expect(report.queryLog.uselessQueries).toBe(0)
  })

  it("marks useless feedback back onto the surfacing query", () => {
    const p = makeGeoplana()
    const memory = p.memories.save({
      namespace: "global",
      type: "context",
      content: "transient detail about a one-off script run",
      importance: 0.3,
    }).memory
    p.search.search({ query: "one-off script run detail", limit: 3, includeEpisodes: false })
    const logId = queryEpisodes(p)[0]!.id

    const fb = p.memories.feedback({ id: memory.id, useful: false })
    expect(fb.creditedRank).toBeNull()

    const hits = p.storage.getEpisode(logId)!.metadata.hits as Array<Record<string, unknown>>
    expect(hits[0]!.useless).toBe(true)
    const report = p.retention.qualityReport(30)
    expect(report.queryLog.uselessQueries).toBe(1)
    expect(report.queryLog.labeledQueries).toBe(1)
    expect(report.queryLog.usedQueries).toBe(0)
  })
})

describe("pipeline precision counters", () => {
  it("records merge, supersede and resolve counters", () => {
    const p = makeGeoplana()
    const first = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a fact to be saved twice and then replaced",
      importance: 0.5,
    }).memory
    // duplicate save -> merged
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a fact to be saved twice and then replaced",
      importance: 0.5,
    })
    expect(p.storage.metricsSince(Date.now() - 60_000, "save:merged").length).toBe(1)
    // supersede -> churn counter
    const newer = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "the replacement fact",
      importance: 0.6,
      supersedes: first.id,
    }).memory
    expect(p.storage.metricsSince(Date.now() - 60_000, "save:supersedes").length).toBe(1)
    // resolve -> per-action precision counter
    p.memories.resolve({ newId: newer.id, oldId: first.id, action: "keep-both" })
    expect(p.storage.metricsSince(Date.now() - 60_000, "resolve:keep-both").length).toBe(1)
  })

  it("records the retention activity counters after a gc run", () => {
    const p = makeGeoplana()
    p.retention.gc()
    const since = Date.now() - 60_000
    for (const event of [
      "gc:compressed",
      "gc:coldExported",
      "gc:evicted",
      "gc:activityLogs",
      "gc:metricsPruned",
    ]) {
      expect(p.storage.metricsSince(since, event).length).toBe(1)
    }
  })

  it("prunes latency samples at the hot window but keeps counters to the cold window", () => {
    const p = makeGeoplana()
    p.storage.recordMetric("latency:test", 5)
    p.storage.recordMetric("counter:test", 1)
    // backdate both to 60 days ago
    ;(p.storage as SqliteStorage).db
      .prepare("UPDATE metrics SET created_at = ?")
      .run(Date.now() - 60 * 86_400_000)
    const pruned = p.storage.deleteMetricsOlderThan(
      Date.now() - 30 * 86_400_000,
      Date.now() - 300 * 86_400_000,
      ["counter:test"],
    )
    expect(pruned).toBe(1)
    expect(p.storage.metricsSince(0, "counter:test").length).toBe(1)
    expect(p.storage.metricsSince(0, "latency:test").length).toBe(0)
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

  it("aggregates value per memory type: decisions read and rated useful", () => {
    const p = makeGeoplana()
    // a decision that gets read and then explicitly rated useful
    const decision = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "ship the audit log in the next release before publishing",
      importance: 0.8,
    }).memory
    p.memories.get(decision.id)
    p.memories.feedback({ id: decision.id, useful: true })
    // a fact that is only read
    const fact = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "the metrics endpoint listens on port 9090",
      importance: 0.5,
    }).memory
    p.memories.get(fact.id)
    // a preference nobody touched
    p.memories.save({
      namespace: "global",
      type: "preference",
      content: "prefer short commit messages",
      importance: 0.4,
    })

    const byType = p.retention.qualityReport(30).outcomes.byType
    expect(byType.decision).toEqual({ total: 1, accessed: 1, useful: 1, useless: 0 })
    expect(byType.fact).toEqual({ total: 1, accessed: 1, useful: 0, useless: 0 })
    expect(byType.preference).toEqual({ total: 1, accessed: 0, useful: 0, useless: 0 })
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
