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

function makePlanaria(): Geoplana {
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
    const p = makePlanaria()
    p.search.search({ query: "anything", limit: 3 })
    const rows = p.storage.metricsSince(0, "search")
    expect(rows).toHaveLength(1)
    expect(rows[0]?.durationMs).toBeGreaterThanOrEqual(0)
  })

  it("hook events record latency samples per event name", () => {
    const p = makePlanaria()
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
    expect(search.mean).toBeCloseTo(50.5, 1)
    const capture = summary.find((s) => s.event === "capture")!
    expect(capture.count).toBe(1)
    expect(capture.p99).toBe(7)
  })

  it("returns an empty list for no samples", () => {
    expect(aggregateMetrics([])).toEqual([])
  })
})
