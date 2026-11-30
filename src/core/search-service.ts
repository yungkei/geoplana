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
    // the same tokenizer the storage side used, for match-coverage scoring
    const original = tokenizeQuery(parsed.query)
    const { coverageTokens } = original
    // terms the trigram index cannot express, from the ORIGINAL query: a
    // literal match on one of them is evidence, an expansion-only match is
    // not
    const literalTokens = [...original.shortTokens, ...original.bigramTokens]
    // candidate generation: widen the FTS query with concept synonyms and
    // intent-scoped terms, so paraphrased / cross-language queries reach the
    // pool at all. Coverage scoring below still uses the ORIGINAL tokens.
    const expanded =
      this.options.expansion === false
        ? { text: parsed.query, added: [] as string[] }
        : expandQuery(parsed.query)
    // the LIKE branch is matched against the EXPANDED text, so the evidence
    // it produced has to be read from the expanded tokens
    const expandedTokens = tokenizeQuery(expanded.text)
    const likeTokens = [...expandedTokens.shortTokens, ...expandedTokens.bigramTokens]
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
      const coverage = matchCoverage(memory.content, coverageTokens)
      const likeMatched = countMatches(memory.content, likeTokens)
      // a LIKE-only row (rank 0.0) matched a term the trigram index cannot
      // express - a two-character Chinese word, for instance. Without a
      // coverage floor it would enter the candidate pool and then lose
      // every ranking round, because trigram coverage is 0 for it.
      const factor = likeOnly(row.rank)
        ? Math.max(coverage.factor, 0.25 + 0.75 * Math.min(1, likeMatched / 3))
        : coverage.factor
      // documents that only match expanded terms rank below literal matches
      const expansionOnly =
        expanded.added.length > 0 &&
        coverage.matched === 0 &&
        countMatches(memory.content, literalTokens) === 0
      const score =
        base *
        (0.5 + memory.importance) *
        recencyFactor(memory.updatedAt) *
        factor *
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
        const coverage = matchCoverage(episode.content, coverageTokens)
        const likeMatched = countMatches(episode.content, likeTokens)
        const factor = likeOnly(row.rank)
          ? Math.max(coverage.factor, 0.25 + 0.75 * Math.min(1, likeMatched / 3))
          : coverage.factor
        const expansionOnly =
          expanded.added.length > 0 &&
          coverage.matched === 0 &&
          countMatches(episode.content, literalTokens) === 0
        hits.push({
          layer: "episode",
          id: episode.id,
          score: base * recencyFactor(episode.createdAt) * factor * (expansionOnly ? 0.5 : 1),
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
  tokens: string[],
): {
  factor: number
  matched: number
} {
  if (tokens.length === 0) return { factor: 1, matched: 0 }
  const lower = content.toLowerCase()
  const matched = tokens.filter((t) => lower.includes(t.toLowerCase())).length
  return { factor: 0.25 + 0.75 * (matched / tokens.length), matched }
}

/** how many of these query terms does the content contain? */
function countMatches(content: string, tokens: string[]): number {
  if (tokens.length === 0) return 0
  const lower = content.toLowerCase()
  let n = 0
  for (const t of tokens) {
    if (lower.includes(t.toLowerCase())) n++
  }
  return n
}

/**
 * Is this a LIKE-only match? The storage layer gives FTS matches their
 * bm25 rank, which SQLite always reports as a negative number, and gives
 * LIKE-only matches 0.0 - so a non-negative rank identifies the rows the
 * trigram index could not express.
 */
function likeOnly(rank: number): boolean {
  return rank >= 0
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
