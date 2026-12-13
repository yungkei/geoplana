import type { EmbeddingProvider } from "../embedding/provider.js"
import type { Storage } from "../storage/storage.js"
import type { Memory } from "../types.js"
import { BILINGUAL_DATASET, type BilingualDataset } from "./bench-bilingual.js"
import { classifyIntent } from "./intent.js"
import type { Params } from "./params.js"
import { SearchService } from "./search-service.js"
import { contentHash } from "./text.js"

// ---------------------------------------------------------------------------
// Bilingual recall bench (docs/SELF-TUNING.md section 9a).
//
// The win criterion for the Chinese-domain goal: every case carries four
// query variants (same-language, cross-language, colloquial Chinese,
// paraphrase), and the report scores each variant kind separately so the
// cross-language and colloquial gaps are visible instead of averaged away.
//
// The optimizer's bench guard runs this alongside the synthetic bench, so a
// promoted parameter must not regress cross-language recall either.
//
// Hybrid retrieval (docs/EMBEDDING-DESIGN.md): the synchronous default is
// unchanged; runBilingualHybridBench additionally backfills vectors and
// prefetches query vectors in its async shell, then evaluates through the
// exact same code path.
// ---------------------------------------------------------------------------

export interface BilingualVariantReport {
  recallAt1: number
  recallAt3: number
  recallAt5: number
  mrr: number
  /** variants where the expected memory was not surfaced at all */
  zeroHit: number
  total: number
}

export interface BilingualBenchReport {
  dataset: { memories: number; cases: number; variants: number }
  /** per-variant-kind breakdown - the four recall paths measured separately */
  perVariant: Record<"same" | "cross" | "colloquial" | "paraphrase", BilingualVariantReport>
  /** aggregate over all variants */
  overall: BilingualVariantReport
  /** per-case ranks per variant kind, for failure inspection */
  cases: Array<{
    id: string
    expect: string
    ranks: Record<"same" | "cross" | "colloquial" | "paraphrase", number>
  }>
}

const VARIANTS = ["same", "cross", "colloquial", "paraphrase"] as const

function seedBilingual(storage: Storage, dataset: BilingualDataset): void {
  const now = Date.now()
  for (const m of dataset.memories) {
    const memory: Memory = {
      id: m.id,
      namespace: "bench-bilingual",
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
}

export function runBilingualBench(
  storage: Storage,
  dataset: BilingualDataset = BILINGUAL_DATASET,
  paramsOverride?: Partial<Params>,
): BilingualBenchReport {
  seedBilingual(storage, dataset)
  return evaluateBilingual(storage, dataset, paramsOverride)
}

/**
 * Hybrid row (docs/EMBEDDING-DESIGN.md): seed, backfill every vector,
 * prefetch all query vectors, then evaluate identically to the lexical
 * run - same corpus, same formulas, one run = one table.
 */
export async function runBilingualHybridBench(
  storage: Storage,
  provider: EmbeddingProvider,
  dataset: BilingualDataset = BILINGUAL_DATASET,
  paramsOverride?: Partial<Params>,
): Promise<BilingualBenchReport> {
  seedBilingual(storage, dataset)
  for (;;) {
    const missing = storage.memoriesMissingEmbeddings(provider.name, 64)
    if (missing.length === 0) break
    const vectors = await provider.embed(missing.map((m) => m.content))
    missing.forEach((memory, index) => {
      const vector = vectors[index]
      if (vector) storage.setMemoryEmbedding(memory.id, provider.name, vector)
    })
  }
  const uniqueQueries = [
    ...new Set(dataset.cases.flatMap((c) => VARIANTS.map((variant) => c.variants[variant]))),
  ]
  const queryVectors = new Map<string, number[]>()
  for (let i = 0; i < uniqueQueries.length; i += 32) {
    const batch = uniqueQueries.slice(i, i + 32)
    const vectors = await provider.embed(batch)
    batch.forEach((query, index) => {
      const vector = vectors[index]
      if (vector) queryVectors.set(query, vector)
    })
  }
  return evaluateBilingual(storage, dataset, paramsOverride, { model: provider.name, queryVectors })
}

function evaluateBilingual(
  storage: Storage,
  dataset: BilingualDataset,
  paramsOverride?: Partial<Params>,
  hybrid?: { model: string; queryVectors: Map<string, number[]> },
): BilingualBenchReport {
  const search = new SearchService(
    storage,
    { queryLog: false, embeddingModel: hybrid?.model },
    paramsOverride,
  )

  const rankLists: Record<(typeof VARIANTS)[number], number[]> = {
    same: [],
    cross: [],
    colloquial: [],
    paraphrase: [],
  }
  const cases: BilingualBenchReport["cases"] = []

  for (const c of dataset.cases) {
    const ranks = {} as Record<(typeof VARIANTS)[number], number>
    for (const variant of VARIANTS) {
      const query = c.variants[variant]
      const profile = classifyIntent(query)
      const hits = search.search(
        {
          query,
          namespaces: ["bench-bilingual"],
          limit: 10,
          includeEpisodes: false,
          boostTypes: profile.boostTypes,
        },
        { queryVector: hybrid?.queryVectors.get(query) },
      )
      const idx = hits.findIndex((h) => h.memory?.id === c.expect)
      const rank = idx >= 0 ? idx + 1 : 0
      ranks[variant] = rank
      rankLists[variant].push(rank)
    }
    cases.push({ id: c.id, expect: c.expect, ranks })
  }

  const scoreVariant = (ranks: number[]): BilingualVariantReport => {
    const recallAt = (k: number) =>
      round4(ranks.filter((r) => r > 0 && r <= k).length / ranks.length)
    const mrr = round4(ranks.reduce((acc, r) => acc + (r > 0 ? 1 / r : 0), 0) / ranks.length)
    return {
      recallAt1: recallAt(1),
      recallAt3: recallAt(3),
      recallAt5: recallAt(5),
      mrr,
      zeroHit: ranks.filter((r) => r === 0).length,
      total: ranks.length,
    }
  }

  const perVariant = {
    same: scoreVariant(rankLists.same),
    cross: scoreVariant(rankLists.cross),
    colloquial: scoreVariant(rankLists.colloquial),
    paraphrase: scoreVariant(rankLists.paraphrase),
  }
  const allRanks = VARIANTS.flatMap((v) => rankLists[v])

  return {
    dataset: {
      memories: dataset.memories.length,
      cases: dataset.cases.length,
      variants: VARIANTS.length,
    },
    perVariant,
    overall: scoreVariant(allRanks),
    cases,
  }
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000
}
