import { splitQueryTerms, tokenizeQuery } from "../storage/query-terms.js"
import type { Storage } from "../storage/storage.js"
import { type SearchHit, type SearchInput, SearchInputSchema } from "../types.js"
import { expandQuery } from "./expansion.js"
import { detectCooccurringConflicts } from "./similarity.js"

export interface SearchOptions {
  /** widen the FTS query with concept synonyms and intent-scoped terms */
  expansion?: boolean
}

/**
 * Phase 1 retrieval: FTS5 (BM25) over both layers.
 * Phase 2 adds vector search + RRF fusion behind this same interface.
 */
export class SearchService {
  constructor(
    private readonly storage: Storage,
    private readonly options: SearchOptions = {},
  ) {}

  search(input: SearchInput): SearchHit[] {
    const start = Date.now()
    try {
      const hits = this.run(input)
      // outcome counter: how many hits the query produced. A zero here means
      // the search found nothing - the signal that decides whether retrieval
      // needs work (expansion, embeddings, ...).
      this.storage.recordMetric("search:hits", hits.length)
      return hits
    } finally {
      this.storage.recordMetric("search", Date.now() - start)
    }
  }

  private run(input: SearchInput): SearchHit[] {
    const parsed = SearchInputSchema.parse(input)
    const hits: SearchHit[] = []
    // same tokenization the storage side used, for match-coverage scoring
    const { ftsTokens, shortTokens } = tokenizeQuery(parsed.query)
    // candidate generation: widen the FTS query with concept synonyms and
    // intent-scoped terms, so paraphrased / cross-language queries reach the
    // pool at all. Coverage scoring below still uses the ORIGINAL tokens.
    const expanded =
      this.options.expansion === false
        ? { text: parsed.query, added: [] as string[] }
        : expandQuery(parsed.query)
    // tag filtering is post-hoc; over-fetch so it cannot under-fill
    const fetchLimit = parsed.tags ? parsed.limit * 4 : parsed.limit * 2

    const memRows = this.storage.searchMemories(expanded.text, {
      namespaces: parsed.namespaces,
      types: parsed.types,
      includeSuperseded: parsed.includeSuperseded,
      limit: fetchLimit,
    })
    memRows.forEach((row, index) => {
      const memory = this.storage.getMemory(row.id)
      if (!memory) return
      // reciprocal-rank base score, adjusted by importance, recency, and
      // how many query tokens the content actually covers
      const base = 1 / (60 + index + 1)
      // soft intent boost: matching types win ties and close gaps, nothing is filtered out
      const boosted = parsed.boostTypes?.includes(memory.type) ?? false
      const coverage = matchCoverage(memory.content, ftsTokens)
      // documents that only match expanded terms rank below literal matches
      const expansionOnly =
        expanded.added.length > 0 &&
        coverage.matched === 0 &&
        !matchesAny(memory.content, shortTokens)
      const score =
        base *
        (0.5 + memory.importance) *
        recencyFactor(memory.updatedAt) *
        coverage.factor *
        (expansionOnly ? 0.5 : 1) *
        (boosted ? 1.5 : 1)
      hits.push({
        layer: "memory",
        id: memory.id,
        score,
        snippet: makeSnippet(memory.content, parsed.query),
        memory,
      })
    })

    if (parsed.includeEpisodes) {
      const epRows = this.storage.searchEpisodes(expanded.text, {
        namespaces: parsed.namespaces,
        limit: parsed.limit,
      })
      epRows.forEach((row, index) => {
        const episode = this.storage.getEpisode(row.id)
        if (!episode) return
        // episodes rank below memories at equal relevance (raw layer)
        const base = 1 / (120 + index + 1)
        const coverage = matchCoverage(episode.content, ftsTokens)
        const expansionOnly =
          expanded.added.length > 0 &&
          coverage.matched === 0 &&
          !matchesAny(episode.content, shortTokens)
        hits.push({
          layer: "episode",
          id: episode.id,
          score:
            base * recencyFactor(episode.createdAt) * coverage.factor * (expansionOnly ? 0.5 : 1),
          snippet: makeSnippet(episode.content, parsed.query),
          episode,
        })
      })
    }

    // tag filter applied post-hoc (tags stored as JSON)
    const filtered = parsed.tags
      ? hits.filter(
          (h) => h.layer !== "memory" || parsed.tags!.some((t) => h.memory!.tags.includes(t)),
        )
      : hits

    const ranked = filtered.sort((a, b) => b.score - a.score).slice(0, parsed.limit)

    // access assurance: only hits actually surfaced count as read, not the
    // whole candidate pool that was inspected during ranking
    for (const hit of ranked) {
      if (hit.layer === "memory") this.storage.touchMemory(hit.id)
    }

    // read-time annotation: mark co-surfacing conflicting memories
    const conflicts = detectCooccurringConflicts(
      ranked.filter((h) => h.memory).map((h) => h.memory!),
    )
    for (const hit of ranked) {
      const withIds = conflicts.get(hit.id)
      if (withIds) hit.possibleConflictWith = withIds
    }

    return ranked
  }
}

/** exponential decay with a 30-day half-life */
function recencyFactor(timestamp: number): number {
  const ageDays = (Date.now() - timestamp) / 86_400_000
  return 0.5 ** (ageDays / 30)
}

/**
 * Match coverage: fraction of query tokens present in the content.
 * A document matching one marginal token must not outrank (via importance)
 * a document covering most of the query; the 0.25 floor keeps every
 * FTS-matched candidate in the race.
 */
function matchCoverage(
  content: string,
  ftsTokens: string[],
): {
  factor: number
  matched: number
} {
  if (ftsTokens.length === 0) return { factor: 1, matched: 0 }
  const lower = content.toLowerCase()
  const matched = ftsTokens.filter((t) => lower.includes(t.toLowerCase())).length
  return { factor: 0.25 + 0.75 * (matched / ftsTokens.length), matched }
}

/** does the content contain any of the short (LIKE-matched) query terms? */
function matchesAny(content: string, shortTokens: string[]): boolean {
  if (shortTokens.length === 0) return false
  const lower = content.toLowerCase()
  return shortTokens.some((t) => lower.includes(t.toLowerCase()))
}

function makeSnippet(content: string, query: string, radius = 80): string {
  const terms = splitQueryTerms(query)
  const lower = content.toLowerCase()
  let pos = -1
  for (const term of terms) {
    pos = lower.indexOf(term.toLowerCase())
    if (pos >= 0) break
  }
  if (pos < 0) return content.slice(0, radius * 2)
  const start = Math.max(0, pos - radius)
  const end = Math.min(content.length, pos + radius)
  return `${start > 0 ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`
}
