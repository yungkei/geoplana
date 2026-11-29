import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { aggregateMetrics } from "../src/core/metrics.js"
import { handleEvent } from "../src/hooks/handler.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { MetricRow } from "../src/storage/storage.js"

let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "geoplana-metrics-"))
  process.env.GEOPLANA_HOME = home
})

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("metrics storage", () => {
  it("records, queries, and prunes latency samples", () => {
    const storage = new SqliteStorage(openMemoryDatabase())
    try {
      storage.recordMetric("search", 12)
      storage.recordMetric("search", 34)
      storage.recordMetric("hook:recall", 56)
      const all = storage.metricsSince(0)
      expect(all).toHaveLength(3)
      expect(all.map((r) => r.event).sort()).toEqual(["hook:recall", "search", "search"])
      const onlySearch = storage.metricsSince(0, "search")
      expect(onlySearch).toHaveLength(2)
      expect(onlySearch.map((r) => r.durationMs).sort((a, b) => a - b)).toEqual([12, 34])
      // prune everything in the future -> nothing deleted; past cutoff -> all gone
      expect(storage.deleteMetricsOlderThan(Date.now() + 1000)).toBe(3)
      expect(storage.metricsSince(0)).toHaveLength(0)
    } finally {
      storage.close()
    }
  })
})

describe("instrumentation", () => {
  it("search records a latency sample", () => {
    const p = makeGeoplana()
    p.search.search({ query: "anything", limit: 3 })
    const rows = p.storage.metricsSince(0, "search")
    expect(rows).toHaveLength(1)
    expect(rows[0]?.durationMs).toBeGreaterThanOrEqual(0)
  })

  it("hook events record latency samples per event name", () => {
    const p = makeGeoplana()
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      messages: [{ role: "user", text: "hello world" }],
    })
    handleEvent(p, "recall", { sessionId: "s1", userText: "short" })
    const events = p.storage.metricsSince(0).map((r) => r.event)
    expect(events).toContain("hook:turn-end")
    expect(events).toContain("hook:recall")
    expect(events).toContain("capture")
  })

  it("recall records outcome hits, and skips too-short prompts", () => {
    const p = makeGeoplana()
    // too short to search: recorded as a skip, never as a zero-hit recall
    handleEvent(p, "recall", { sessionId: "s1", userText: "short" })
    const skipped = p.storage.metricsSince(0, "hook:recall:skipped")
    expect(skipped).toHaveLength(1)
    expect(p.storage.metricsSince(0, "hook:recall:hits")).toHaveLength(0)

    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "the release pipeline uses rolling releases",
      importance: 0.6,
    })
    handleEvent(p, "recall", {
      sessionId: "s1",
      userText: "rolling releases in the release pipeline",
    })
    // a genuine zero-hit recall (searched, found nothing) still counts
    handleEvent(p, "recall", {
      sessionId: "s1",
      userText: "unrelated topic that matches nothing in the store",
    })
    const outcomes = p.storage.metricsSince(0, "hook:recall:hits")
    expect(outcomes).toHaveLength(2)
    const values = outcomes.map((r) => r.durationMs).sort()
    expect(values[0]).toBe(0) // searched, nothing relevant found
    expect(values[1]).toBeGreaterThan(0) // matching memory found
  })
})

describe("aggregateMetrics", () => {
  it("computes percentiles per event", () => {
    const rows: MetricRow[] = []
    for (let i = 1; i <= 100; i++) {
      rows.push({ id: i, event: "search", durationMs: i, createdAt: i })
    }
    rows.push({ id: 101, event: "capture", durationMs: 7, createdAt: 101 })
    const summary = aggregateMetrics(rows)
    expect(summary).toHaveLength(2)
    const search = summary.find((s) => s.event === "search")!
    expect(search.count).toBe(100)
    expect(search.p50).toBe(50)
    expect(search.p95).toBe(95)
    expect(search.p99).toBe(99)
    expect(search.max).toBe(100)
    expect(search.min).toBe(1)
    expect(search.mean).toBeCloseTo(50.5, 1)
    const capture = summary.find((s) => s.event === "capture")!
    expect(capture.count).toBe(1)
    expect(capture.p99).toBe(7)
  })

  it("marks latency events as milliseconds and hides the misleading zero count", () => {
    const rows: MetricRow[] = [
      { id: 1, event: "search", durationMs: 0, createdAt: 1 },
      { id: 2, event: "search", durationMs: 4, createdAt: 2 },
    ]
    const [summary] = aggregateMetrics(rows)
    expect(summary?.kind).toBe("latency")
    expect(summary?.unit).toBe("ms")
    // a 0 ms sample is a fast call, not a failure - no zero counter here
    expect(summary?.zeros).toBeUndefined()
    expect(summary?.zeroRate).toBeUndefined()
  })

  it("counts zero-valued samples (outcome counters like recall hits)", () => {
    const rows: MetricRow[] = [
      { id: 1, event: "hook:recall:hits", durationMs: 0, createdAt: 1 },
      { id: 2, event: "hook:recall:hits", durationMs: 2, createdAt: 2 },
      { id: 3, event: "hook:recall:hits", durationMs: 0, createdAt: 3 },
      { id: 4, event: "hook:recall:hits", durationMs: 3, createdAt: 4 },
    ]
    const [summary] = aggregateMetrics(rows)
    expect(summary?.count).toBe(4)
    expect(summary?.zeros).toBe(2)
    expect(summary?.zeroRate).toBe(0.5)
    expect(summary?.kind).toBe("counter")
    expect(summary?.unit).toBe("count")
    expect(summary?.mean).toBeCloseTo(1.25, 2)
  })

  it("treats search hits and save conflicts as counters", () => {
    const rows: MetricRow[] = [
      { id: 1, event: "search:hits", durationMs: 0, createdAt: 1 },
      { id: 2, event: "search:hits", durationMs: 5, createdAt: 2 },
      { id: 3, event: "save:conflicts", durationMs: 0, createdAt: 3 },
    ]
    const summary = aggregateMetrics(rows)
    const hits = summary.find((s) => s.event === "search:hits")!
    const conflicts = summary.find((s) => s.event === "save:conflicts")!
    expect(hits.kind).toBe("counter")
    expect(hits.zeroRate).toBe(0.5)
    expect(conflicts.kind).toBe("counter")
    expect(conflicts.zeros).toBe(1)
  })

  it("returns an empty list for no samples", () => {
    expect(aggregateMetrics([])).toEqual([])
  })
})
