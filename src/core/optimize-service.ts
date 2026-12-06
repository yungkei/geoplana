import { v7 as uuidv7 } from "uuid"
import type { Config } from "../config.js"
import { createMemoryStorage } from "../storage/index.js"
import type { Storage } from "../storage/storage.js"
import { runBench } from "./bench.js"
import { runBilingualBench } from "./bench-bilingual-run.js"
import {
  candidatesFor,
  defaultParams,
  extractorSuspensionResets,
  nonDefaultParams,
  PARAM_SPEC,
  type ParamKey,
  type Params,
  resolveParams,
} from "./params.js"
import { SearchService } from "./search-service.js"

const DAY_MS = 86_400_000

/** promotion margin: a candidate must beat the active objective by this */
const PROMOTION_MARGIN = 0.05
/** bench regression tolerance (docs/SELF-TUNING.md §4.3 gate 3) */
const BENCH_TOLERANCE = 0.01
/** evidence gate: enough hook recalls AND enough labeled outcomes */
const EVIDENCE_MIN_RECALLS = 100
const EVIDENCE_MIN_LABEL_RATE = 0.3
/** objective weights are fixed in the design - they never drift */
const W_USED_RANK = 0.5
const W_PRECISION = 0.3
const W_DEMOTION = 0.2

export interface LabeledHit {
  id: string
  useful: boolean
  useless: boolean
  rank: number
}

export interface LabeledQuery {
  query: string
  namespaces: string[] | null
  types: string[] | null
  boostTypes: string[] | null
  limit: number
  includeEpisodes: boolean
  hits: LabeledHit[]
}

export interface OptimizeObjective {
  /** fraction of labeled queries whose useful hit surfaces within limit */
  labeledPrecision: number
  /** mean rank of useful hits (lower is better); 0 when none found */
  avgUsedRank: number
  /** mean rank of useless hits (higher is better); 0 when none present */
  uselessDemotion: number
  /** weighted objective score; higher is better */
  score: number
}

export interface OptimizeReport {
  /** evidence gate: not enough production evidence to promote anything */
  gate: "blocked" | "dry-run" | "promoted" | "no-change"
  windowDays: number
  evidence: { recalls: number; labelRate: number; labeledQueries: number }
  baseline: OptimizeObjective
  /** per-sweep candidates, in the deterministic evaluation order */
  candidates: Array<{
    key: ParamKey
    value: number
    objective: OptimizeObjective
    benchOk: boolean
    accepted: boolean
  }>
  promoted: Partial<Params>
  /** the parameter set active after this run */
  active: Partial<Params>
  generation: number
}

export class OptimizeService {
  constructor(
    private readonly storage: Storage,
    private readonly config: Config,
  ) {}

  /**
   * Read the labeled evidence from the query log: queries whose hits were
   * written back as useful or useless. Unlabeled queries cannot rank-label
   * anything and are ignored by the objective (docs/SELF-TUNING.md §4.1).
   */
  private labeledQueries(windowDays: number): LabeledQuery[] {
    const episodes = this.storage.listEpisodes({
      kind: "query",
      createdAfter: Date.now() - windowDays * DAY_MS,
      limit: 5000,
    })
    const out: LabeledQuery[] = []
    for (const episode of episodes) {
      const hits = Array.isArray(episode.metadata.hits) ? episode.metadata.hits : []
      const labeled: LabeledHit[] = []
      for (const hit of hits) {
        if (typeof hit !== "object" || hit === null) continue
        const entry = hit as {
          id?: unknown
          rank?: unknown
          useful?: unknown
          useless?: unknown
        }
        if (entry.useful === true || entry.useless === true) {
          labeled.push({
            id: String(entry.id),
            useful: entry.useful === true,
            useless: entry.useless === true,
            rank: typeof entry.rank === "number" ? entry.rank : 0,
          })
        }
      }
      if (labeled.length === 0) continue
      out.push({
        query: String(episode.metadata.query ?? episode.content),
        namespaces: nullableArray(episode.metadata.namespaces),
        types: nullableArray(episode.metadata.types),
        boostTypes: nullableArray(episode.metadata.boostTypes),
        limit: typeof episode.metadata.limit === "number" ? episode.metadata.limit : 3,
        includeEpisodes: episode.metadata.includeEpisodes !== false,
        hits: labeled,
      })
    }
    return out
  }

  /**
   * Replay the labeled queries against the CURRENT store with a transient
   * parameter override and score the objective (docs/SELF-TUNING.md §4.1).
   */
  private objective(queries: LabeledQuery[], params: Params): OptimizeObjective {
    // touch: false - replays must not inflate access counters; queryLog:
    // false - a replay is evidence consumption, not new evidence
    const search = new SearchService(this.storage, { queryLog: false, touch: false }, params)
    let precisionHits = 0
    let usedRankSum = 0
    let usedCount = 0
    let demotionSum = 0
    let demotionCount = 0
    for (const q of queries) {
      const hits = search.search({
        query: q.query,
        namespaces: q.namespaces ?? undefined,
        types: (q.types ?? undefined) as never,
        boostTypes: (q.boostTypes ?? undefined) as never,
        limit: q.limit,
        includeEpisodes: q.includeEpisodes,
      })
      const byId = new Map(hits.map((h, i) => [h.id, i + 1]))
      let queryOk = true
      let queryHasUseful = false
      for (const labeled of q.hits) {
        const rank = byId.get(labeled.id)
        if (labeled.useful) {
          queryHasUseful = true
          if (rank !== undefined && rank <= q.limit) {
            usedRankSum += rank
            usedCount++
          } else {
            queryOk = false
          }
        }
        if (labeled.useless) {
          demotionSum += rank !== undefined ? rank : q.limit + 1
          demotionCount++
        }
      }
      if (!queryHasUseful || queryOk) precisionHits++
    }
    const total = queries.length
    const labeledPrecision = total > 0 ? precisionHits / total : 0
    const avgUsedRank = usedCount > 0 ? usedRankSum / usedCount : 0
    const uselessDemotion = demotionCount > 0 ? demotionSum / demotionCount : 0
    // objective: lower used rank is better, precision and demotion are
    // already "higher is better" - so the score is a plain weighted sum of
    // inverted used rank (normalized by limit), precision and demotion.
    const rankScore = usedCount > 0 ? Math.max(0, 1 - (avgUsedRank - 1) / 10) : 0
    const score =
      W_USED_RANK * rankScore + W_PRECISION * labeledPrecision + W_DEMOTION * uselessDemotion
    return { labeledPrecision, avgUsedRank, uselessDemotion, score }
  }

  /**
   * Bench guard (gate 3): candidate params must not regress the synthetic
   * bench NOR the bilingual bench (docs/SELF-TUNING.md §9a - a promotion
   * that regresses cross-language recall is a loss, not a win).
   */
  private benchOk(params: Params): boolean {
    const candidateStore = createMemoryStorage()
    const baselineStore = createMemoryStorage()
    try {
      const candidate = runBench(candidateStore, undefined, params)
      const baseline = runBench(baselineStore, undefined, defaultParams())
      for (const metric of ["recallAt1", "recallAt3", "mrr"] as const) {
        if (candidate.intent[metric] < baseline.intent[metric] - BENCH_TOLERANCE) {
          return false
        }
      }
      // bilingual guard: the Chinese-domain goal is measurable through
      // cross-language and colloquial recall, so those are gated too
      const candidateBi = runBilingualBench(candidateStore, undefined, params)
      const baselineBi = runBilingualBench(baselineStore, undefined, defaultParams())
      for (const kind of ["cross", "colloquial", "same", "paraphrase"] as const) {
        if (
          candidateBi.perVariant[kind].recallAt1 <
          baselineBi.perVariant[kind].recallAt1 - BENCH_TOLERANCE
        ) {
          return false
        }
      }
      return true
    } finally {
      candidateStore.close()
      baselineStore.close()
    }
  }

  /**
   * Run one optimization pass (docs/SELF-TUNING.md §4). dryRun evaluates
   * everything but writes nothing - the CLI default.
   */
  optimize(windowDays = 30, dryRun = true): OptimizeReport {
    const queries = this.labeledQueries(windowDays)
    const { params: active, generation } = resolveParams(this.storage)
    const recalls = this.storage.metricsSince(
      Date.now() - windowDays * DAY_MS,
      "hook:recall:hits",
    ).length
    const labelRate = queries.length > 0 ? 1 : 0 // labeled count below; rate computed from log
    const evidence = { recalls, labelRate, labeledQueries: queries.length }

    // evidence gate: below the threshold the optimizer refuses to promote
    const labeledShare =
      queries.length + this.unlabeledCount(windowDays) > 0
        ? queries.length / (queries.length + this.unlabeledCount(windowDays))
        : 0
    evidence.labelRate = round2(labeledShare)
    const gated = recalls < EVIDENCE_MIN_RECALLS || labeledShare < EVIDENCE_MIN_LABEL_RATE
    const baseline = this.objective(queries, active)
    const report: OptimizeReport = {
      gate: gated ? "blocked" : dryRun ? "dry-run" : "no-change",
      windowDays,
      evidence,
      baseline,
      candidates: [],
      promoted: {},
      active: nonDefaultParams(active),
      generation,
    }
    if (gated) return report

    // deterministic coordinate descent (docs/SELF-TUNING.md §4.2): fixed
    // key order, fixed grid, one key at a time, two sweeps at most.
    const current: Params = { ...active }
    let best = baseline
    const keys = (Object.keys(PARAM_SPEC) as ParamKey[]).sort()
    for (let sweep = 0; sweep < 2; sweep++) {
      let improved = false
      for (const key of keys) {
        for (const value of candidatesFor(key, current[key])) {
          const candidate = { ...current, [key]: value }
          const objective = this.objective(queries, candidate)
          const gain = objective.score - best.score
          const benchOk = gain > PROMOTION_MARGIN ? this.benchOk(candidate) : true
          const accepted = gain > PROMOTION_MARGIN && benchOk
          report.candidates.push({ key, value, objective, benchOk, accepted })
          if (accepted) {
            current[key] = value
            best = objective
            report.promoted[key] = value
            improved = true
          }
        }
      }
      if (!improved) break
    }
    report.active = nonDefaultParams(current)

    // Phase B: importance calibration runs on every apply, independent of
    // parameter promotion - it is a separate learning mechanism with its
    // own evidence (outcome counts on memories), not a replay result.
    const calibration = dryRun ? [] : this.calibrateImportance()

    if (Object.keys(report.promoted).length === 0 && calibration.length === 0) return report

    if (!dryRun) {
      if (Object.keys(report.promoted).length > 0) {
        this.storage.setParams(
          (Object.entries(report.promoted) as Array<[ParamKey, number]>).map(([key, value]) => ({
            key,
            value,
            updatedBy: "optimizer",
          })),
        )
      }
      const { generation: newGen } = resolveParams(this.storage)
      report.generation = newGen
      this.storage.insertParamReport({
        id: uuidv7(),
        createdAt: Date.now(),
        generation: newGen,
        objective: JSON.stringify({ baseline, candidates: report.candidates }),
        promoted: JSON.stringify(report.promoted),
        bench: JSON.stringify({
          guard: "bench+bilingual",
          tolerance: BENCH_TOLERANCE,
          importanceCalibration: calibration,
        }),
      })
      report.gate = "promoted"
    }
    return report
  }

  /**
   * Importance self-calibration (docs/SELF-TUNING.md §6): memories with at
   * least 3 outcome events (useful/useless feedback) get a bounded nudge.
   * Useful pulls up, useless pushes down with double weight - a useless
   * rating cost someone a read. Pinned memories are exempt; the range is
   * clamped to [0.1, 1.0]. Returns the nudges for the run report.
   */
  private calibrateImportance(): Array<{ id: string; from: number; to: number }> {
    const nudges: Array<{ id: string; from: number; to: number }> = []
    const memories = this.storage.listMemories({ limit: 10000 })
    for (const memory of memories) {
      if (memory.pinned) continue
      const meta = memory.metadata as Record<string, unknown>
      const useful = typeof meta.feedbackUseful === "number" ? meta.feedbackUseful : 0
      const useless = typeof meta.feedbackUseless === "number" ? meta.feedbackUseless : 0
      const events = useful + useless
      if (events < 3) continue
      // net signal: useless counts double; needs to clear the noise floor
      const net = useful - useless * 2
      if (Math.abs(net) < 2) continue
      const step = net > 0 ? 0.05 : -0.05
      const from = memory.importance
      const to = Math.min(1.0, Math.max(0.1, from + step))
      if (to === from) continue
      this.storage.updateMemory(memory.id, { importance: to })
      nudges.push({ id: memory.id, from, to })
    }
    return nudges
  }

  /** queries without any outcome label - context for the label rate */
  private unlabeledCount(windowDays: number): number {
    const episodes = this.storage.listEpisodes({
      kind: "query",
      createdAfter: Date.now() - windowDays * DAY_MS,
      limit: 5000,
    })
    let count = 0
    for (const episode of episodes) {
      const hits = Array.isArray(episode.metadata.hits) ? episode.metadata.hits : []
      const anyLabeled = hits.some(
        (h) =>
          typeof h === "object" &&
          h !== null &&
          ((h as { useful?: unknown }).useful === true ||
            (h as { useless?: unknown }).useless === true),
      )
      if (!anyLabeled) count++
    }
    return count
  }

  /** restore the defaults as a new generation - auditable, never a delete */
  reset(): { generation: number } {
    this.storage.setParams([
      ...(Object.keys(PARAM_SPEC) as ParamKey[]).map((key) => ({
        key,
        value: PARAM_SPEC[key].def,
        updatedBy: "user",
      })),
      // suspension flags are params-table state too: one generation
      // restores the defaults and the suspended extractors together
      // (docs/SELF-TUNING.md §11b)
      ...extractorSuspensionResets(this.storage),
    ])
    const { generation } = resolveParams(this.storage)
    return { generation }
  }

  /**
   * The observability block for memory_stats (docs/SELF-TUNING.md §7.6):
   * whether the optimizer is on, how far the evidence gate is from passing,
   * which params currently differ from defaults, and the last report.
   */
  status(windowDays = 30): {
    enabled: boolean
    windowDays: number
    evidenceGate: {
      recalls: number
      labelRate: number
      required: { recalls: number; labelRate: number }
    }
    activeNonDefaults: Partial<Params>
    generation: number
    lastReport: { id: string; createdAt: number; promoted: unknown } | null
  } {
    const { params, generation } = resolveParams(this.storage)
    const labeled = this.labeledQueries(windowDays).length
    const total = this.labeledQueries(windowDays).length + this.unlabeledCount(windowDays)
    const recalls = this.storage.metricsSince(
      Date.now() - windowDays * DAY_MS,
      "hook:recall:hits",
    ).length
    const latest = this.storage.latestParamReport()
    return {
      enabled: this.config.optimizer.enabled,
      windowDays,
      evidenceGate: {
        recalls,
        labelRate: total > 0 ? round2(labeled / total) : 0,
        required: { recalls: EVIDENCE_MIN_RECALLS, labelRate: EVIDENCE_MIN_LABEL_RATE },
      },
      activeNonDefaults: nonDefaultParams(params),
      generation,
      lastReport: latest
        ? {
            id: latest.id,
            createdAt: latest.createdAt,
            promoted: safeJson(latest.promoted),
          }
        : null,
    }
  }
}

function nullableArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.length > 0 ? (value as string[]) : null
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}
