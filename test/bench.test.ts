import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { runBench } from "../src/core/bench.js"
import { BENCH_DATASET } from "../src/core/bench-dataset.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-bench-"))
})

describe("bench dataset sanity", () => {
  it("has unique memory ids and valid expectations", () => {
    const ids = BENCH_DATASET.memories.map((m) => m.id)
    expect(new Set(ids).size).toBe(ids.length)
    const known = new Set(ids)
    for (const c of BENCH_DATASET.cases) {
      expect(c.expect.length).toBeGreaterThan(0)
      for (const id of c.expect) expect(known.has(id)).toBe(true)
    }
    const caseIds = BENCH_DATASET.cases.map((c) => c.id)
    expect(new Set(caseIds).size).toBe(caseIds.length)
  })
})

describe("runBench", () => {
  it("produces recall and mrr reports for both modes", () => {
    const storage = new SqliteStorage(openMemoryDatabase())
    try {
      const report = runBench(storage)
      expect(report.dataset.memories).toBe(BENCH_DATASET.memories.length)
      expect(report.dataset.cases).toBe(BENCH_DATASET.cases.length)
      for (const mode of [report.baseline, report.intent]) {
        expect(mode.cases).toHaveLength(BENCH_DATASET.cases.length)
        expect(mode.recallAt1).toBeGreaterThanOrEqual(0)
        expect(mode.recallAt1).toBeLessThanOrEqual(1)
        expect(mode.recallAt3).toBeGreaterThanOrEqual(mode.recallAt1)
        expect(mode.recallAt5).toBeGreaterThanOrEqual(mode.recallAt3)
        expect(mode.mrr).toBeGreaterThan(0)
        expect(mode.mrr).toBeLessThanOrEqual(1)
      }
      // the fixture is designed so nearly all queries retrieve their target in top-5
      expect(report.baseline.recallAt5).toBeGreaterThanOrEqual(0.9)
      // intent boost must never hide a memory: never worse than baseline
      expect(report.intent.recallAt5).toBeGreaterThanOrEqual(report.baseline.recallAt5)
      expect(report.intent.mrr).toBeGreaterThanOrEqual(report.baseline.mrr)
      // and it must actually earn its place on the intent probe (q13)
      expect(report.intent.recallAt1).toBeGreaterThan(report.baseline.recallAt1)

      // semantic-gap track: present, and it stays a REAL lexical gap -
      // without query expansion it collapses (measured recall@1 0.278),
      // and expansion is what closes it to parity with the overall
      // baseline. (The historical assertion that the expanded gap track
      // must rank BELOW the overall baseline was retired on 2026-12-08:
      // gating the LIKE floor on measurable coverage removed the
      // incidental-token inflation that kept gap queries harder, and the
      // two are now equal at rank 1 - which is the improvement.)
      expect(report.dataset.gapCases).toBeGreaterThan(0)
      expect(report.semanticGap.baseline.cases).toHaveLength(report.dataset.gapCases)
      expect(report.semanticGap.expansionOff.recallAt1).toBeLessThan(
        report.semanticGap.baseline.recallAt1,
      )
      expect(report.semanticGap.baseline.recallAt1).toBeGreaterThanOrEqual(0.75)
      expect(report.semanticGap.baseline.recallAt5).toBeGreaterThanOrEqual(0.75)
      expect(report.semanticGap.intent.recallAt5).toBeGreaterThanOrEqual(
        report.semanticGap.baseline.recallAt5,
      )
      // query expansion must never make a track worse, and must visibly
      // help the semantic-gap track - that is the regression gate
      expect(report.baseline.recallAt5).toBeGreaterThanOrEqual(report.expansionOff.recallAt5)
      expect(report.baseline.mrr).toBeGreaterThanOrEqual(report.expansionOff.mrr)
      expect(report.semanticGap.baseline.recallAt5).toBeGreaterThan(
        report.semanticGap.expansionOff.recallAt5,
      )
    } finally {
      storage.close()
    }
  })
})
