// Self-tuning optimizer tests (docs/SELF-TUNING.md): params-as-data
// resolution, deterministic candidates, the four promotion gates, and the
// auditable reset.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import {
  candidatesFor,
  defaultParams,
  nonDefaultParams,
  resolveParams,
} from "../src/core/params.js"
import { SearchService } from "../src/core/search-service.js"
import { createStorage, type Storage } from "../src/storage/index.js"
import type { SqliteStorage } from "../src/storage/sqlite-storage.js"

let dir: string
let storage: Storage
let p: Geoplana

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-opt-"))
  storage = createStorage(join(dir, "test.db"))
  p = new Geoplana(storage)
})

afterEach(() => {
  p.close()
  rmSync(dir, { recursive: true, force: true })
})

/**
 * Deterministic win scenario: a 30-day-old useful memory (importance 0.9)
 * is buried under a fresh useless memory (importance 0.5) at the default
 * 30-day recency half-life - the old memory's recency is 0.5 while the
 * fresh one's is 1. A longer half-life restores the old memory's rank.
 * The importance values are chosen so that no importanceWeight inside its
 * bounds can flip the ranking: (w+0.9)/2 < (w+0.5) for every w in
 * [0.1, 1.0], so the recency half-life is the only key the descent can
 * promote. Both contents cover the same query tokens, so coverage and
 * base are a wash. NOTE: contents must differ or save() merges them as
 * duplicates; and backdating must come AFTER feedback, because feedback
 * writes memory metadata via updateMemory, which refreshes updated_at.
 */
function seedLabeledEvidence() {
  const QUERY = "zebra apple"
  const usefulMemory = p.memories.save({
    namespace: "global",
    type: "context",
    content: "the zebra apple is ripe",
    importance: 0.9,
  }).memory
  const uselessMemory = p.memories.save({
    namespace: "global",
    type: "context",
    content: "a zebra apple tastes sweet",
    importance: 0.5,
  }).memory
  // the search writes the query-log episode used by the optimizer
  p.search.search({ query: QUERY, limit: 3, includeEpisodes: false })
  // outcome write-back labels the hits on the query episode
  p.memories.feedback({ id: usefulMemory.id, useful: true })
  p.memories.feedback({ id: uselessMemory.id, useful: false })
  // backdate the useful memory 30 days (after feedback, see note above)
  ;(storage as SqliteStorage).db
    .prepare("UPDATE memories SET updated_at = ? WHERE id = ?")
    .run(Date.now() - 30 * 86_400_000, usefulMemory.id)
  return { usefulMemory, uselessMemory }
}

/** evidence gate requires >= 100 hook recalls in the window */
function seedRecallMetrics() {
  for (let i = 0; i < 120; i++) {
    storage.recordMetric("hook:recall:hits", 3)
  }
}

describe("params-as-data", () => {
  it("resolves defaults when the params table is empty", () => {
    const { params, generation } = resolveParams(storage)
    expect(params).toEqual(defaultParams())
    expect(generation).toBe(0)
  })

  it("table override wins over defaults, transient override wins over table", () => {
    storage.setParams([{ key: "recencyHalfLifeDays", value: 60, updatedBy: "optimizer" }])
    const fromTable = resolveParams(storage)
    expect(fromTable.params.recencyHalfLifeDays).toBe(60)
    expect(fromTable.generation).toBe(1)
    const transient = resolveParams(storage, { recencyHalfLifeDays: 14 })
    expect(transient.params.recencyHalfLifeDays).toBe(14)
  })

  it("out-of-bounds values fall back to defaults silently", () => {
    storage.setParams([{ key: "recencyHalfLifeDays", value: 9999, updatedBy: "user" }])
    const { params } = resolveParams(storage)
    expect(params.recencyHalfLifeDays).toBe(30)
  })

  it("nonDefaultParams reports only the overridden keys", () => {
    const params = { ...defaultParams(), fetchCap: 1200 }
    expect(nonDefaultParams(params)).toEqual({ fetchCap: 1200 })
  })

  it("candidates are the deterministic grid inside bounds, excluding current", () => {
    const candidates = candidatesFor("recencyHalfLifeDays", 30)
    expect(candidates[0]).toBe(7)
    expect(candidates).not.toContain(30)
    expect(candidates.every((v) => v >= 7 && v <= 180)).toBe(true)
    // same call, same list - determinism is the optimizer's spine
    expect(candidatesFor("recencyHalfLifeDays", 30)).toEqual(candidates)
  })

  it("effective params land in the query-log snapshot", () => {
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "the metrics endpoint listens on port 9090",
      importance: 0.6,
    })
    const search = new SearchService(
      storage,
      { queryLog: true },
      {
        recencyHalfLifeDays: 60,
      },
    )
    search.search({
      query: "which port does the metrics endpoint use",
      limit: 3,
      includeEpisodes: false,
    })
    const log = storage.listEpisodes({ kind: "query", limit: 1 })[0]!
    const params = log.metadata.params as Record<string, unknown>
    expect(params.recencyHalfLifeDays).toBe(60)
  })

  it("replay searches do not inflate access counters (touch: false)", () => {
    seedLabeledEvidence()
    seedRecallMetrics()
    const before = storage.listMemories({ limit: 10 }).map((m) => m.accessCount)
    p.optimizer.optimize(30, true)
    const after = storage.listMemories({ limit: 10 }).map((m) => m.accessCount)
    // the optimize run replayed hundreds of candidate searches; the access
    // counts must be identical to before - replays are not user reads
    expect(after).toEqual(before)
    // one full optimize run can exceed the default 5s when the suite runs
    // in parallel; use the same explicit budget as the two-run case below.
  }, 15_000)
})

describe("optimizer gates", () => {
  it("blocks promotion below the evidence gate", () => {
    seedLabeledEvidence()
    // no hook:recall:hits samples - the gate must refuse
    const report = p.optimizer.optimize(30, true)
    expect(report.gate).toBe("blocked")
    expect(report.candidates).toHaveLength(0)
    expect(report.promoted).toEqual({})
  })

  it("promotes the longer half-life that rescues the useful hit (dry-run)", () => {
    seedLabeledEvidence()
    seedRecallMetrics()
    const report = p.optimizer.optimize(30, true)
    expect(report.gate).toBe("dry-run")
    // a longer half-life raises the 30-day-old useful memory's recency
    // above the fresh useless one - the optimizer must find it
    expect(report.promoted.recencyHalfLifeDays).toBeDefined()
    expect(report.promoted.recencyHalfLifeDays).toBeGreaterThan(30)
    expect(report.candidates.length).toBeGreaterThan(0)
    // determinism: the same evidence produces the same report
    const again = p.optimizer.optimize(30, true)
    expect(again.promoted).toEqual(report.promoted)
    // dry-run writes nothing
    const { params } = resolveParams(storage)
    expect(params.recencyHalfLifeDays).toBe(30)
    // two full optimize runs, each replaying hundreds of candidate
    // searches: comfortably over the default 5s when the suite runs
    // in parallel, so this test carries its own timeout
  }, 15_000)

  it("writes params and a report row on apply, and reset restores defaults", () => {
    seedLabeledEvidence()
    seedRecallMetrics()
    const report = p.optimizer.optimize(30, false)
    expect(report.gate).toBe("promoted")
    expect(report.generation).toBe(1)
    const { params, generation } = resolveParams(storage)
    expect(generation).toBe(1)
    expect(params.recencyHalfLifeDays).toBe(report.promoted.recencyHalfLifeDays)
    // the report row is the audit trail
    const latest = storage.latestParamReport()
    expect(latest).not.toBeNull()
    expect(latest!.generation).toBe(1)
    expect(JSON.parse(latest!.promoted)).toEqual(report.promoted)
    // reset restores defaults as a new generation
    const reset = p.optimizer.reset()
    expect(reset.generation).toBe(2)
    expect(resolveParams(storage).params.recencyHalfLifeDays).toBe(30)
  })

  it("status reports the evidence gate progress and active non-defaults", () => {
    seedLabeledEvidence()
    seedRecallMetrics()
    p.optimizer.optimize(30, false)
    const status = p.optimizer.status(30)
    expect(status.enabled).toBe(false)
    expect(status.evidenceGate.recalls).toBe(120)
    expect(status.evidenceGate.labelRate).toBe(1)
    expect(status.activeNonDefaults.recencyHalfLifeDays).toBeGreaterThan(30)
    expect(status.lastReport).not.toBeNull()
  })
})
