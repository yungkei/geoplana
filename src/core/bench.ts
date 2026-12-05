import type { Storage } from "../storage/storage.js"
import type { Memory } from "../types.js"
import {
  BENCH_DATASET,
  BENCH_GAP_CASES,
  type BenchCase,
  type BenchDataset,
} from "./bench-dataset.js"
import { classifyIntent } from "./intent.js"
import type { Params } from "./params.js"
import { SearchService } from "./search-service.js"
import { contentHash } from "./text.js"

export interface BenchCaseResult {
  id: string
  query: string
  expect: string[]
  /** 1-based rank of each expected memory in the result list; 0 = not found */
  ranks: number[]
}

export interface BenchModeReport {
  /** fraction of expected memories found in top-1/3/5, averaged over cases */
  recallAt1: number
  recallAt3: number
  recallAt5: number
  /** mean reciprocal rank of the first expected memory */
  mrr: number
  cases: BenchCaseResult[]
}

export interface BenchReport {
  dataset: { memories: number; cases: number; gapCases: number }
  /** expansion on, no intent boost */
  baseline: BenchModeReport
  /** same queries with recall intent recognition boosting matching types */
  intent: BenchModeReport
  /** same queries with query expansion disabled (plain lexical matching) */
  expansionOff: BenchModeReport
  delta: { recallAt1: number; recallAt3: number; recallAt5: number; mrr: number }
  /**
   * Semantic-gap track: paraphrase / cross-lingual / conceptual probes.
   * The expansion-off mode is the honest pre-expansion baseline; the gap
   * quantifies what lexical matching cannot reach and what an optional
   * embedding layer would still have to close.
   */
  semanticGap: { baseline: BenchModeReport; intent: BenchModeReport; expansionOff: BenchModeReport }
}

/**
 * Search-quality benchmark: seeds the bundled dataset into a fresh store and
 * scores every query in three modes — plain lexical matching (expansion
 * off), the shipped configuration (expansion on) and the intent-boosted
 * variant — so search changes can be evaluated for regressions before
 * release.
 *
 * paramsOverride runs the bench against a candidate parameter set without
 * touching the params table: this is the optimizer's bench guard
 * (docs/SELF-TUNING.md §4.3, gate 3).
 */
export function runBench(
  storage: Storage,
  dataset: BenchDataset = BENCH_DATASET,
  paramsOverride?: Partial<Params>,
): BenchReport {
  const now = Date.now()
  for (const m of dataset.memories) {
    const memory: Memory = {
      id: m.id,
      namespace: "bench",
      type: m.type,
      content: m.content,
      summary: null,
      tags: [],
      metadata: {},
      importance: 0.5,
      pinned: false,
      supersededBy: null,
      sourceEpisodeId: null,
      contentHash: contentHash(m.content),
      accessCount: 0,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
    }
    storage.insertMemory(memory)
  }

  const search = new SearchService(storage, { queryLog: false }, paramsOverride)
  const plainSearch = new SearchService(
    storage,
    { expansion: false, queryLog: false },
    paramsOverride,
  )
  const runCases = (
    cases: BenchCase[],
    useIntent: boolean,
    useExpansion = true,
  ): BenchModeReport => {
    const service = useExpansion ? search : plainSearch
    const results: BenchCaseResult[] = cases.map((c) => {
      const profile = useIntent ? classifyIntent(c.query) : { intent: "lookup" as const }
      const hits = service.search({
        query: c.query,
        namespaces: ["bench"],
        limit: 10,
        includeEpisodes: false,
        boostTypes: profile.boostTypes,
      })
      const ranks = c.expect.map((id) => {
        const idx = hits.findIndex((h) => h.memory?.id === id)
        return idx >= 0 ? idx + 1 : 0
      })
      return { id: c.id, query: c.query, expect: c.expect, ranks }
    })
    return score(results)
  }

  const baseline = runCases(dataset.cases, false)
  const intent = runCases(dataset.cases, true)
  const expansionOff = runCases(dataset.cases, false, false)
  const gapBaseline = runCases(BENCH_GAP_CASES, false)
  const gapIntent = runCases(BENCH_GAP_CASES, true)
  const gapExpansionOff = runCases(BENCH_GAP_CASES, false, false)
  return {
    dataset: {
      memories: dataset.memories.length,
      cases: dataset.cases.length,
      gapCases: BENCH_GAP_CASES.length,
    },
    baseline,
    intent,
    expansionOff,
    delta: {
      recallAt1: round4(intent.recallAt1 - baseline.recallAt1),
      recallAt3: round4(intent.recallAt3 - baseline.recallAt3),
      recallAt5: round4(intent.recallAt5 - baseline.recallAt5),
      mrr: round4(intent.mrr - baseline.mrr),
    },
    semanticGap: {
      baseline: gapBaseline,
      intent: gapIntent,
      expansionOff: gapExpansionOff,
    },
  }
}

function score(cases: BenchCaseResult[]): BenchModeReport {
  const recallAt = (k: number): number => {
    const perCase = cases.map(
      (c) => c.ranks.filter((rank) => rank > 0 && rank <= k).length / c.expect.length,
    )
    return round4(perCase.reduce((acc, v) => acc + v, 0) / cases.length)
  }
  const mrr = round4(
    cases.reduce((acc, c) => {
      const first = Math.min(
        ...c.ranks.map((rank) => (rank === 0 ? Number.POSITIVE_INFINITY : rank)),
      )
      return acc + (Number.isFinite(first) ? 1 / first : 0)
    }, 0) / cases.length,
  )
  return { recallAt1: recallAt(1), recallAt3: recallAt(3), recallAt5: recallAt(5), mrr, cases }
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000
}
