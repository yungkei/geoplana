import { v7 as uuidv7 } from "uuid"
import { splitQueryTerms, tokenizeQuery } from "../storage/query-terms.js"
import type { SearchRow, Storage } from "../storage/storage.js"
import { type SearchHit, type SearchInput, SearchInputSchema } from "../types.js"
import { corroboratedSources, type ExpandedQuery, expandQuery } from "./expansion.js"
import { isExpired } from "./expiry.js"
import { defaultParams, type Params, resolveParams } from "./params.js"
import { namespaceKind } from "./scope.js"
import { detectCooccurringConflicts } from "./similarity.js"
import { contentHash, stripPrivate } from "./text.js"

export interface SearchOptions {
  /** widen the FTS query with concept synonyms and intent-scoped terms */
  expansion?: boolean
  /**
   * record every search as a query-log episode (truncated query,
   * namespaces, surfaced hits with branch tags). The quality report and
   * the zero-hit measurement are computed from this evidence - only the
   * bench turns it off.
   */
  queryLog?: boolean
  /**
   * bump access counters for surfaced hits (access assurance). The
   * optimizer's replay turns this off: one autotune run replays hundreds
   * of queries, and counting them as reads would inflate accessCount.
   */
  touch?: boolean
  /**
   * Current embedding model tag (docs/EMBEDDING-DESIGN.md). The vector
   * pool activates only when the async caller also supplies a
   * queryVector; without one, retrieval is byte-identical to the
   * zero-dependency default.
   */
  embeddingModel?: string
}

/**
 * The tunable scoring parameters, as data instead of inline literals.
 *
 * Two reasons this exists:
 * - every value is logged with the query (the `params` snapshot), so a
 *   replay after retuning can tell which parameter set produced a
 *   historical ranking. Without the snapshot, changing a constant would
 *   silently invalidate every older log entry.
 * - 1.2.0 self-tuning edits exactly these values; the optimizer needs
 *   them addressable by name.
 *
 * These are the code DEFAULTS (docs/SELF-TUNING.md §3): the params table
 * overrides them at read time, and a transient override (optimizer
 * replay) wins over both. They are kept as a plain object for callers
 * that only need the defaults.
 */
export const SCORING_PARAMS: Params = defaultParams()

export class SearchService {
  constructor(
    private readonly storage: Storage,
    private readonly options: SearchOptions = {},
    /**
     * Transient parameter override for the optimizer's replay runs and
     * tests: wins over the params table, never persisted (docs/SELF-TUNING.md
     * §3). Production callers simply omit it.
     */
    private readonly paramsOverride?: Partial<Params>,
  ) {}

  /**
   * Learned concept pairs that earned activation (docs/SELF-TUNING.md §5):
   * a pair needs 3 corroborations from expansion-rescued hits that were
   * later marked used. Loaded per search so new pairs activate without a
   * restart; a storage failure degrades to no learned pairs.
   */
  private activeLearnedPairs(): Array<{ source: string; target: string }> {
    try {
      return this.storage
        .listLearnedPairs()
        .filter((pair) => pair.evidence >= 3)
        .map((pair) => ({ source: pair.source, target: pair.target }))
    } catch {
      return []
    }
  }

  search(input: SearchInput, runtime?: { queryVector?: number[] }): SearchHit[] {
    const start = Date.now()
    try {
      const hits = this.run(input, runtime)
      // outcome counter: how many hits the query produced. A zero here means
      // the search found nothing - the signal that decides whether retrieval
      // needs work (expansion, embeddings, ...).
      this.storage.recordMetric("search:hits", hits.length)
      return hits
    } finally {
      this.storage.recordMetric("search", Date.now() - start)
    }
  }

  /**
   * The evidence layer: every search becomes a query-log episode, so the
   * quality report can answer "how often do we find nothing" and "which
   * branch earns its keep" from data instead of guesswork. The full search
   * input and the expansion provenance are recorded too, because the
   * replay-based tuning this evidence feeds has to reproduce the search
   * exactly as it happened.
   *
   * Same privacy rule as the capture pipeline: <private> segments are
   * stripped, and a fully private query leaves no trace at all.
   *
   * Identical queries are NOT deduped by content hash - a user asking the
   * same question twice is two evidence samples, not one.
   */
  private logQuery(
    parsed: ReturnType<typeof SearchInputSchema.parse>,
    expanded: ExpandedQuery,
    hits: SearchHit[],
    params: Params,
    candidates?: SearchHit[],
  ): void {
    if (this.options.queryLog === false) return
    const clean = stripPrivate(parsed.query.slice(0, 500))
    if (!clean) return
    const now = Date.now()
    try {
      this.storage.insertEpisode({
        id: uuidv7(),
        namespace: parsed.namespaces?.[0] ?? "global",
        sessionId: parsed.sessionId ?? null,
        kind: "query",
        content: clean,
        metadata: {
          namespaces: parsed.namespaces ?? null,
          types: parsed.types ?? null,
          tags: parsed.tags ?? null,
          boostTypes: parsed.boostTypes ?? null,
          limit: parsed.limit,
          includeEpisodes: parsed.includeEpisodes,
          includeSuperseded: parsed.includeSuperseded,
          // parameter snapshot: which effective scoring values produced
          // this ranking (defaults overridden by the params table). A
          // replay after retuning must be able to tell "the old
          // parameters ranked it this way" from "the new ones would".
          params: { ...params, expansion: this.options.expansion !== false },
          // expansion provenance: which terms the concept table added.
          // Without this, the evidence cannot tell a literal hit from an
          // expansion-rescued one. `pairs` maps each original term to the
          // form it added - the learned-pairs miner needs the attribution.
          expansion: {
            on: expanded.added.length > 0 || expanded.text !== parsed.query,
            added: expanded.added.slice(0, 32),
            pairs: expanded.pairs.slice(0, 32),
          },
          hitCount: hits.length,
          hits: hits.map((h, i) => ({
            id: h.id,
            layer: h.layer,
            branch: h.branch ?? "fts",
            nsKind: h.nsKind ?? "other",
            expansionOnly: h.expansionOnly ?? false,
            rank: i + 1,
            // the score at ranking time: the rank margin (rank1 vs rank2)
            // is how you tell a narrow win from a landslide, and a replay
            // after a parameter change checks itself against these values
            score: h.score,
          })),
          // candidate-pool snapshot (top 20 by score, beyond the surfaced
          // hits): rerank replay compares candidate scores against these,
          // so a parameter change that moves a buried candidate into the
          // surfaced set is measurable without re-running the search
          candidates: (candidates ?? hits).slice(0, 20).map((c) => ({
            id: c.id,
            layer: c.layer,
            score: c.score,
            branch: c.branch ?? "fts",
            nsKind: c.nsKind ?? "other",
            expansionOnly: c.expansionOnly ?? false,
          })),
        },
        contentHash: contentHash(`${now}:${clean}`),
        createdAt: now,
        compressed: false,
        digest: null,
      })
    } catch {
      // the evidence layer must never break the search it observes
    }
  }

  private run(input: SearchInput, runtime?: { queryVector?: number[] }): SearchHit[] {
    const parsed = SearchInputSchema.parse(input)
    // effective params for this search: code defaults overridden by the
    // params table, overridden by the transient replay override (never
    // persisted). The snapshot in the query log records these values.
    const effective = resolveParams(this.storage, this.paramsOverride).params
    const hits: SearchHit[] = []
    // the same tokenizer the storage side used, for match-coverage scoring
    const original = tokenizeQuery(parsed.query)
    const { coverageTokens } = original
    // terms the trigram index cannot express, from the ORIGINAL query: a
    // literal match on one of them is evidence, an expansion-only match is
    // not. Purely numeric tokens are excluded: a document that happens to
    // contain "2" (the hour in "at 2 in the morning") is not a literal
    // match for "搜索索引凌晨 2 点重建吗", and treating it as one threw
    // away the bridge credit of the memory that actually answers.
    const literalTokens = [...original.shortTokens, ...original.bigramTokens].filter((t) =>
      LEXICAL_TOKEN.test(t),
    )
    // candidate generation: widen the FTS query with concept synonyms and
    // intent-scoped terms, so paraphrased / cross-language queries reach the
    // pool at all. Coverage scoring below still uses the ORIGINAL tokens.
    // Learned pairs (docs/SELF-TUNING.md §5) activate at 3 corroborations -
    // they are additive next to the curated concept table.
    const activeLearnedPairs = this.options.expansion === false ? [] : this.activeLearnedPairs()
    const expanded =
      this.options.expansion === false
        ? {
            text: parsed.query,
            added: [] as string[],
            pairs: [] as Array<{ source: string; target: string }>,
          }
        : expandQuery(parsed.query, undefined, activeLearnedPairs)
    // the LIKE branch is matched against the EXPANDED text, so the evidence
    // it produced has to be read from the expanded tokens
    const expandedTokens = tokenizeQuery(expanded.text)
    const likeTokens = [...expandedTokens.shortTokens, ...expandedTokens.bigramTokens]
    // tag filtering is post-hoc; over-fetch so it cannot under-fill.
    // An unfiltered search faces the whole pool, so it over-fetches wider:
    // measured on a real store, a broad FTS pool crowded the target out of
    // a limit*2 window and the unfiltered recall collapsed from 8/8 to 5/8.
    const mult =
      parsed.namespaces && parsed.namespaces.length > 0
        ? effective.fetchMultFiltered
        : effective.fetchMultUnfiltered
    const fetchLimit = Math.min(
      parsed.limit * (parsed.tags ? Math.max(mult, effective.fetchMultTaggedFloor) : mult),
      effective.fetchCap,
    )

    const memRows = this.storage.searchMemories(expanded.text, {
      namespaces: parsed.namespaces,
      types: parsed.types,
      includeSuperseded: parsed.includeSuperseded,
      limit: fetchLimit,
    })
    // hybrid retrieval: RRF-fuse the lexical candidates with the vector
    // ranking when the async caller prefetched a query vector. Without a
    // vector this returns memRows untouched (zero-dependency default).
    const { rows: fusedRows, vecOnly } = this.fuseVectorRows(
      memRows,
      parsed,
      runtime?.queryVector,
      effective,
    )
    fusedRows.forEach((row, index) => {
      const memory = this.storage.getMemory(row.id)
      if (!memory) return
      // time-point expiry: a memory past its validUntil deadline is not an
      // answer anymore (expiry.ts) - skipped here and in the context ring
      if (isExpired(memory)) {
        this.storage.recordMetric("recall:expired", 1)
        return
      }
      // reciprocal-rank base score, adjusted by importance, recency, and
      // how many query tokens the content actually covers
      const base = 1 / (effective.memoryBaseDivisor + index + 1)
      // soft intent boost: matching types win ties and close gaps, nothing is filtered out
      const boosted = parsed.boostTypes?.includes(memory.type) ?? false
      const coverage = matchCoverage(memory.content, coverageTokens)
      const likeMatched = countMatches(memory.content, likeTokens)
      // documents that only match expanded terms rank below literal matches
      const expansionOnly =
        !vecOnly.has(row.id) &&
        expanded.added.length > 0 &&
        coverage.matched === 0 &&
        countMatches(memory.content, literalTokens) === 0
      // how many expanded terms does the content actually contain? A single
      // coincidental synonym keeps the full penalty; a cross-language target
      // corroborated by several bridged forms earns it back linearly, so a
      // one-token literal distractor cannot outrank a well-bridged target.
      // Corroboration is counted per query-side CONCEPT, not per matched
      // form: deploy/release/releases are all synonyms of the single source
      // concept that matched the query, so a memory about release cadence
      // cannot claim three independent corroborations.
      const bridgeMatches = expansionOnly ? corroboratedSources(memory.content, expanded.pairs) : 0
      // A cross-language target has zero coverage of the ORIGINAL query
      // tokens by construction - its terms live on the other side of the
      // bridge. Without this, every such target is pinned at the 0.25
      // coverage floor while a same-language distractor matching one
      // incidental token scores higher and is not expansion-penalized
      // (measured: cross-language recall@1 0.325 with targets at rank 2-8).
      // Corroborated bridged forms count as coverage the same way a
      // LIKE-only row's term matches earn their floor.
      const bridgeCoverage = expansionOnly
        ? 0.25 + 0.75 * Math.min(1, bridgeMatches / effective.bridgeFullCredit)
        : 0
      // a LIKE-only row (rank 0.0) matched a term the trigram index cannot
      // express - a two-character Chinese word, for instance. Without a
      // coverage floor it would enter the candidate pool and then lose
      // every ranking round, because trigram coverage is 0 for it.
      // The floor only rescues rows whose evidence the coverage metric
      // cannot see (matched === 0): a row that matched one incidental
      // query token already has a measured factor, and lifting it above
      // that measurement let single-token distractors outrank a
      // corroborated cross-language target (measured: cross recall@1
      // stuck at 0.65 while recall@3 was 0.925 - targets retrieved but
      // ranked 2-5).
      const likeFloor =
        likeOnly(row.rank) && coverage.matched === 0
          ? effective.likeFloorBase +
            effective.likeFloorSlope * Math.min(1, likeMatched / effective.likeFloorMatches)
          : 0
      // a vector-only row's evidence is semantic: the coverage metric
      // cannot see it either, so it earns the bridge-analogous floor
      // (default 0.6, docs/EMBEDDING-DESIGN.md) instead of losing every
      // ranking round at coverage 0
      const vecFloor = vecOnly.has(row.id) && coverage.matched === 0 ? effective.vecCoverage : 0
      const factor = likeOnly(row.rank)
        ? Math.max(coverage.factor, bridgeCoverage, likeFloor, vecFloor)
        : Math.max(coverage.factor, bridgeCoverage, vecFloor)
      const expansionPenalty = expansionOnly
        ? effective.expansionOnlyPenalty +
          (1 - effective.expansionOnlyPenalty) *
            Math.min(1, bridgeMatches / effective.bridgeFullCredit)
        : 1
      const score =
        base *
        (effective.importanceWeight + memory.importance) *
        recencyFactor(memory.updatedAt, effective.recencyHalfLifeDays) *
        factor *
        expansionPenalty *
        (boosted ? effective.intentBoost : 1)
      hits.push({
        layer: "memory",
        id: memory.id,
        score,
        snippet: makeSnippet(memory.content, parsed.query),
        memory,
        branch: vecOnly.has(row.id) ? "vec" : likeOnly(row.rank) ? "like" : "fts",
        nsKind: namespaceKind(memory.namespace),
        expansionOnly,
      })
    })

    if (parsed.includeEpisodes) {
      const epRows = this.storage.searchEpisodes(expanded.text, {
        namespaces: parsed.namespaces,
        limit: parsed.limit,
        // the query log is evidence for the quality report, not content
        excludeKinds: ["query"],
      })
      epRows.forEach((row, index) => {
        const episode = this.storage.getEpisode(row.id)
        if (!episode) return
        // episodes rank below memories at equal relevance (raw layer)
        const base = 1 / (effective.episodeBaseDivisor + index + 1)
        const coverage = matchCoverage(episode.content, coverageTokens)
        const likeMatched = countMatches(episode.content, likeTokens)
        // same floor rule as memories: only rescue rows whose coverage
        // the metric could not measure (matched === 0)
        const likeFloor =
          likeOnly(row.rank) && coverage.matched === 0
            ? effective.likeFloorBase +
              effective.likeFloorSlope * Math.min(1, likeMatched / effective.likeFloorMatches)
            : 0
        const factor = likeOnly(row.rank) ? Math.max(coverage.factor, likeFloor) : coverage.factor
        const expansionOnly =
          expanded.added.length > 0 &&
          coverage.matched === 0 &&
          countMatches(episode.content, literalTokens) === 0
        hits.push({
          layer: "episode",
          id: episode.id,
          score:
            base *
            recencyFactor(episode.createdAt, effective.recencyHalfLifeDays) *
            factor *
            (expansionOnly ? effective.expansionOnlyPenalty : 1),
          snippet: makeSnippet(episode.content, parsed.query),
          episode,
          branch: likeOnly(row.rank) ? "like" : "fts",
          nsKind: namespaceKind(episode.namespace),
          expansionOnly,
        })
      })
    }

    // tag filter applied post-hoc (tags stored as JSON)
    const filtered = parsed.tags
      ? hits.filter(
          (h) => h.layer !== "memory" || parsed.tags!.some((t) => h.memory!.tags.includes(t)),
        )
      : hits

    // context ring: surface the capture-order neighbours of the strongest
    // direct hits. A conversational answer often shares no words with the
    // question - the lexically-matching turn is the question echo next to
    // it (measured: 6 of 14 LOCOMO zeroHits had the annotated evidence
    // turn stored immediately beside a retrieved turn). Neighbours enter
    // at a discounted score, so a direct match always outranks its own
    // context and the ring only ever lifts candidates the pool already
    // considers relevant.
    const withContext = this.addContextNeighbors(filtered, parsed, effective)

    const sorted = withContext.sort((a, b) => b.score - a.score)
    const ranked = this.sliceWithContextSlots(sorted, parsed.limit, effective.contextSlots)

    // access assurance: only hits actually surfaced count as read, not the
    // whole candidate pool that was inspected during ranking. The optimizer's
    // replay opts out - a replay run is not a user reading the memory.
    if (this.options.touch !== false) {
      for (const hit of ranked) {
        if (hit.layer === "memory") this.storage.touchMemory(hit.id)
      }
    }

    // read-time annotation: mark co-surfacing conflicting memories
    const conflicts = detectCooccurringConflicts(
      ranked.filter((h) => h.memory).map((h) => h.memory!),
    )
    // disturbance metric: how often the read-time nag actually fires -
    // the data that decides whether session-level dedup is needed
    // (docs: CONFLICT-PRECISION F3)
    if (conflicts.size > 0) this.storage.recordMetric("conflict:read-flag", conflicts.size)
    for (const hit of ranked) {
      const withIds = conflicts.get(hit.id)
      if (withIds) hit.possibleConflictWith = withIds
    }

    this.logQuery(parsed, expanded, ranked, effective, sorted)

    return ranked
  }

  /**
   * Context ring: for the strongest direct hits, surface the memory
   * inserted immediately before and after each in capture order.
   * A neighbour already in the pool keeps max(own score, discounted
   * parent score); one outside the pool enters with the discounted
   * score and branch "ctx". Deterministic: parents are taken in score
   * order, ties resolve by pool order, and each neighbour keeps the
   * highest discount any parent grants it.
   */
  private addContextNeighbors(
    hits: SearchHit[],
    parsed: SearchInput,
    effective: Params,
  ): SearchHit[] {
    if (effective.contextExpandTopK < 1 || effective.contextNeighborFactor <= 0) return hits
    const parents = hits
      .filter((h) => h.layer === "memory")
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.round(effective.contextExpandTopK))
    if (parents.length === 0) return hits
    const byId = new Map(hits.map((h) => [h.id, h]))
    const extra: SearchHit[] = []
    for (const parent of parents) {
      const { prev, next } = this.storage.getAdjacentMemories(parent.id)
      for (const neighbor of [prev, next]) {
        if (!neighbor) continue
        // superseded rows stay out of the ring unless the caller asked
        // for them, mirroring the direct pool's rule
        if (neighbor.supersededBy && !parsed.includeSuperseded) continue
        // expired time-point memories stay out of the ring too - the ring
        // must not smuggle back what the direct pool just skipped
        if (isExpired(neighbor)) continue
        // the tag filter binds ring entries too: a reserved ctx slot must
        // not smuggle in a neighbour the caller explicitly filtered out
        if (parsed.tags && !parsed.tags.some((t) => neighbor.tags.includes(t))) continue
        const score = parent.score * effective.contextNeighborFactor
        const existing = byId.get(neighbor.id)
        if (existing) {
          if (score > existing.score) existing.score = score
          continue
        }
        const hit: SearchHit = {
          layer: "memory",
          id: neighbor.id,
          score,
          snippet: makeSnippet(neighbor.content, parsed.query),
          memory: neighbor,
          branch: "ctx",
          nsKind: namespaceKind(neighbor.namespace),
          expansionOnly: false,
        }
        byId.set(neighbor.id, hit)
        extra.push(hit)
      }
    }
    return extra.length > 0 ? [...hits, ...extra] : hits
  }

  /**
   * RRF fusion (docs/EMBEDDING-DESIGN.md): the lexical candidate list and
   * the vector ranking are merged with reciprocal-rank scores
   * (1/(60+rank)), which needs no calibration between bm25-ish and cosine
   * scales and is fully deterministic. Vector-only candidates join as
   * rank-0 rows flagged in vecOnly - the scoring pass gives them the
   * vecCoverage floor and the "vec" branch tag. Without a query vector
   * the lexical order is returned untouched.
   */
  private fuseVectorRows(
    memRows: SearchRow[],
    parsed: ReturnType<typeof SearchInputSchema.parse>,
    queryVector: number[] | undefined,
    effective: Params,
  ): { rows: SearchRow[]; vecOnly: Set<string> } {
    const model = this.options.embeddingModel
    const vecOnly = new Set<string>()
    if (!queryVector || queryVector.length === 0 || !model) return { rows: memRows, vecOnly }
    const vectors = this.storage.memoryEmbeddings({
      model,
      namespaces: parsed.namespaces,
      includeSuperseded: parsed.includeSuperseded,
    })
    if (vectors.length === 0) return { rows: memRows, vecOnly }
    const ranked = vectors
      .map((row) => ({ id: row.id, sim: cosineSimilarity(queryVector, row.vector) }))
      .sort((a, b) => b.sim - a.sim || (a.id < b.id ? -1 : 1))
      .slice(0, effective.vecTopK)
    const K = 60
    const rrf = new Map<string, number>()
    memRows.forEach((row, index) => {
      rrf.set(row.id, 1 / (K + index + 1))
    })
    ranked.forEach((row, index) => {
      rrf.set(row.id, (rrf.get(row.id) ?? 0) + (effective.vecWeight * 1) / (K + index + 1))
    })
    const lexIndex = new Map(memRows.map((row, index) => [row.id, index]))
    const rowById = new Map(memRows.map((row) => [row.id, row]))
    const ordered = [...rrf.entries()].sort(
      (a, b) =>
        b[1] - a[1] ||
        (lexIndex.get(a[0]) ?? 1e9) - (lexIndex.get(b[0]) ?? 1e9) ||
        (a[0] < b[0] ? -1 : 1),
    )
    const rows: SearchRow[] = []
    for (const [id] of ordered) {
      const existing = rowById.get(id)
      if (existing) {
        rows.push(existing)
        continue
      }
      // vector-only candidate: the type filter still binds it (storage
      // applied it to the lexical rows, the vector scan cannot)
      const memory = this.storage.getMemory(id)
      if (!memory) continue
      if (parsed.types && !parsed.types.includes(memory.type)) continue
      vecOnly.add(id)
      rows.push({ id, rank: 0 })
    }
    return { rows, vecOnly }
  }

  /**
   * ctx slot reservation (0 = pure score competition, the 1.2.2
   * behavior). A discounted ring neighbour can lose every ranking round
   * in a crowded pool even when it sits one turn away from a strong hit
   * (measured: LOCOMO conv-42#q0's evidence scored 0.0057 vs the pool's
   * rank-10 direct hit at 0.0100, so widening contextExpandTopK changed
   * nothing). With slots > 0, up to that many final positions are
   * reserved for the best ctx hits; direct hits fill the rest. The
   * stable sort keeps a direct hit ahead of its own context on ties.
   */
  private sliceWithContextSlots(sorted: SearchHit[], limit: number, slots: number): SearchHit[] {
    if (slots <= 0) return sorted.slice(0, limit)
    const direct = sorted.filter((h) => h.branch !== "ctx")
    const ctx = sorted.filter((h) => h.branch === "ctx")
    // Small-limit guard (measured on real store 2026-12-26): reserving all
    // 3 ctx slots at limit=3 left `direct.slice(0, 0)` — queries returned
    // 3 adjacent non-matching memories and ZERO direct hits even when the
    // correct fts/like hit sat at rank 1-2. Cap ctx reservation at half the
    // limit (limit=1 -> 0 ctx, limit=3 -> <=1 ctx, limit>=6 unchanged).
    const ctxTake = Math.min(slots, ctx.length, limit, Math.floor(limit / 2))
    const merged = [...direct.slice(0, limit - ctxTake), ...ctx.slice(0, ctxTake)]
    return merged.sort((a, b) => b.score - a.score)
  }
}

/** cosine similarity over Float32 blobs; degenerate vectors score 0 */
function cosineSimilarity(a: number[], b: Float32Array): number {
  let dot = 0
  let normA = 0
  let normB = 0
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    const x = a[i]!
    const y = b[i]!
    dot += x * y
    normA += x * x
    normB += y * y
  }
  return normA > 0 && normB > 0 ? dot / Math.sqrt(normA * normB) : 0
}

/** exponential decay with a configurable half-life */
function recencyFactor(timestamp: number, halfLifeDays: number): number {
  const ageDays = (Date.now() - timestamp) / 86_400_000
  return 0.5 ** (ageDays / halfLifeDays)
}

/**
 * A token that carries meaning on its own: it has at least one letter or
 * CJK character. Bare numbers ("2", "30") match too many documents to
 * count as evidence of a literal match.
 */
const LEXICAL_TOKEN = /[\p{L}]/u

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
