// Bilingual bench tests (docs/SELF-TUNING.md section 9a): the win criterion
// for the Chinese-domain goal, measured per query variant kind.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BILINGUAL_DATASET } from "../src/core/bench-bilingual.js"
import { runBilingualBench } from "../src/core/bench-bilingual-run.js"
import { createStorage, type Storage } from "../src/storage/index.js"

let dir: string
let storage: Storage

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-bilingual-"))
  storage = createStorage(join(dir, "test.db"))
})

afterEach(() => {
  storage.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("bilingual bench", () => {
  it("scores every case in all four variant kinds", () => {
    const report = runBilingualBench(storage)
    expect(report.dataset.cases).toBe(BILINGUAL_DATASET.cases.length)
    for (const kind of ["same", "cross", "colloquial", "paraphrase"] as const) {
      expect(report.perVariant[kind].total).toBe(BILINGUAL_DATASET.cases.length)
    }
    expect(report.overall.total).toBe(BILINGUAL_DATASET.cases.length * 4)
  })

  it("same-language variants recall the target; the report exposes the gaps", () => {
    const report = runBilingualBench(storage)
    // same-language direct phrasing is the floor: it must be near-perfect
    expect(report.perVariant.same.recallAt1).toBeGreaterThanOrEqual(0.7)
    // every case row carries all four ranks
    for (const c of report.cases) {
      expect(Object.keys(c.ranks).sort()).toEqual(["colloquial", "cross", "paraphrase", "same"])
    }
    // zeroHit counts are consistent with the ranks
    for (const kind of ["same", "cross", "colloquial", "paraphrase"] as const) {
      const zeroes = report.cases.filter((c) => c.ranks[kind] === 0).length
      expect(report.perVariant[kind].zeroHit).toBe(zeroes)
    }
  })

  it("is deterministic: same dataset, same report", () => {
    const dir2 = mkdtempSync(join(tmpdir(), "geoplana-bilingual-2-"))
    const storage2 = createStorage(join(dir2, "test.db"))
    try {
      const a = runBilingualBench(storage)
      const b = runBilingualBench(storage2)
      expect(a.overall).toEqual(b.overall)
      expect(a.cases).toEqual(b.cases)
    } finally {
      storage2.close()
      rmSync(dir2, { recursive: true, force: true })
    }
  })

  it("accepts a params override (the optimizer's bench guard path)", () => {
    const report = runBilingualBench(storage, undefined, { intentBoost: 2.0 })
    expect(report.overall.total).toBe(BILINGUAL_DATASET.cases.length * 4)
  })
})
