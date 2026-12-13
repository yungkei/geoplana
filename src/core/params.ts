import type { ParamWrite, Storage } from "../storage/storage.js"

/**
 * Tunable scalars as data (docs/SELF-TUNING.md §3).
 *
 * Every tunable decision declares its default, bounds and optimizer step
 * here - the SPEC map is the single place the optimizer, the reader and
 * the CLI agree on what may change and by how much. Anything outside the
 * declared bounds is treated as corrupt and falls back to the default.
 */
export interface ParamSpec {
  /** code default - identical to the value the shipped code used */
  def: number
  min: number
  max: number
  /** coordinate-descent step for the optimizer */
  step: number
}

/** the tunable keys, in the shape SCORING_PARAMS already speaks */
export const PARAM_SPEC = {
  fetchMultFiltered: { def: 2, min: 1, max: 4, step: 1 },
  fetchMultUnfiltered: { def: 6, min: 2, max: 12, step: 2 },
  fetchMultTaggedFloor: { def: 4, min: 2, max: 8, step: 1 },
  fetchCap: { def: 600, min: 100, max: 2000, step: 100 },
  importanceWeight: { def: 0.5, min: 0.1, max: 1.0, step: 0.1 },
  recencyHalfLifeDays: { def: 30, min: 7, max: 180, step: 7 },
  // measured finding #3: 60 under-weighted the storage-side pool order
  // (bm25 + LIKE insertion); 30 sharpens rank differentiation and lifted
  // bilingual overall recall@1 from 0.813 to 0.881 with recall@3 at 0.975
  // (docs/cross-sweep.ts sweep, 2026-12-08)
  memoryBaseDivisor: { def: 30, min: 10, max: 200, step: 10 },
  episodeBaseDivisor: { def: 120, min: 60, max: 400, step: 20 },
  // measured finding #2: 0.5 loses to recency+importance; bounds let the
  // optimizer explore a stricter penalty
  expansionOnlyPenalty: { def: 0.5, min: 0.2, max: 1.0, step: 0.1 },
  // how many expanded terms must appear in the content before a soft bridge
  // (several corroborating synonyms) earns full credit against the flat
  // expansion-only penalty: one coincidental LIKE token stays penalized,
  // a cross-language target matching three bridged forms does not
  bridgeFullCredit: { def: 3, min: 1, max: 6, step: 1 },
  intentBoost: { def: 1.5, min: 1.0, max: 2.5, step: 0.1 },
  // context ring: a capture-order neighbour of a strong hit scores at
  // this fraction of the parent's score. Measured: 6 of 14 LOCOMO
  // zeroHits had the annotated evidence turn stored immediately beside a
  // retrieved turn (the question-echo turn matches the query, the answer
  // shares no words with it). 0.5 is the two-track optimum from
  // docs/ring-sweep.ts: LOCOMO misses 14 -> 9 with recall@10 +12.5pts,
  // while bilingual recall@3 gives up only 0.6pts (0.975 -> 0.969);
  // 0.8 rescued the same LOCOMO cases but pushed bilingual @3 to 0.931
  contextNeighborFactor: { def: 0.5, min: 0.0, max: 1.0, step: 0.05 },
  // how many top-ranked hits get their neighbours surfaced (0 = ring off)
  contextExpandTopK: { def: 3, min: 0, max: 10, step: 1 },
  // reserved final slots for ring (ctx) hits; 0 = pure score competition
  // (the 1.2.2 behavior). Measured: widening contextExpandTopK alone
  // changes nothing in a crowded pool - a discounted neighbour at 0.0057
  // never outranks a rank-10 direct hit at 0.0100 (LOCOMO conv-42#q0).
  // Reservation guarantees the ring is VISIBLE, not just scored. Default
  // 3 from docs/anchor-slots-sweep.ts: LOCOMO recall@10 0.775 -> 0.800,
  // zeroHits 9 -> 8, @1/@3 and the bilingual track unchanged; slots 1/2
  // evict rank-9/10 direct evidence and are net-negative.
  contextSlots: { def: 3, min: 0, max: 3, step: 1 },
  // vector-only candidates earn this coverage floor (hybrid retrieval,
  // docs/EMBEDDING-DESIGN.md): their evidence is semantic, so the
  // lexical coverage metric cannot see them - same rescue role as
  // bridgeCoverage for cross-language targets. Only read when a query
  // vector was supplied; lexical-only searches never touch it.
  vecCoverage: { def: 0.15, min: 0.0, max: 1.0, step: 0.05 },
  // vector RRF term weight and how many vector-ranked rows join the
  // fusion. Defaults from docs/vec-sweep.ts (bge-m3, both tracks):
  // w0.5/k20/f0.15 keeps bilingual >= lexical baseline on every column
  // while LOCOMO @10 0.80 -> 0.90, zeroHits 8 -> 4, multi @10 0.5 -> 0.8;
  // the disclosed trade is LOCOMO @1 0.350 -> 0.325 (one case).
  vecWeight: { def: 0.5, min: 0.0, max: 2.0, step: 0.25 },
  vecTopK: { def: 20, min: 5, max: 200, step: 5 },
  likeFloorBase: { def: 0.25, min: 0.1, max: 0.6, step: 0.05 },
  likeFloorSlope: { def: 0.75, min: 0.2, max: 1.0, step: 0.1 },
  likeFloorMatches: { def: 3, min: 1, max: 10, step: 1 },
} as const satisfies Record<string, ParamSpec>

export type ParamKey = keyof typeof PARAM_SPEC

/** full set of effective values with defaults applied */
export type Params = Record<ParamKey, number>

export function defaultParams(): Params {
  const out = {} as Record<string, number>
  for (const key of Object.keys(PARAM_SPEC) as ParamKey[]) {
    out[key] = PARAM_SPEC[key].def
  }
  return out as Params
}

/**
 * Layered resolution (docs/SELF-TUNING.md §3): code defaults first, then
 * the params table overrides, then a transient override map the caller
 * provides (optimizer replay / tests). A missing, corrupt or out-of-bounds
 * value silently falls back to the default - a wiped params table still
 * yields a working search.
 */
export function resolveParams(
  storage: Pick<Storage, "listParams">,
  overrides?: Partial<Params>,
): { params: Params; generation: number } {
  const params = defaultParams()
  let generation = 0
  try {
    for (const row of storage.listParams()) {
      const spec = PARAM_SPEC[row.key as ParamKey]
      if (!spec) continue // unknown key (from a newer build) - ignore, do not crash
      if (typeof row.value !== "number" || row.value < spec.min || row.value > spec.max) continue
      params[row.key as ParamKey] = row.value
      generation = Math.max(generation, row.generation)
    }
  } catch {
    // the evidence store must never break search; defaults are the fallback
  }
  if (overrides) {
    for (const key of Object.keys(overrides) as ParamKey[]) {
      const value = overrides[key]
      const spec = PARAM_SPEC[key]
      if (typeof value === "number" && value >= spec.min && value <= spec.max) {
        params[key] = value
      }
    }
  }
  return { params, generation }
}

/** the subset of params that differ from defaults (for stats display) */
export function nonDefaultParams(params: Params): Partial<Params> {
  const out: Partial<Params> = {}
  for (const key of Object.keys(PARAM_SPEC) as ParamKey[]) {
    if (params[key] !== PARAM_SPEC[key].def) out[key] = params[key]
  }
  return out
}

/**
 * Deterministic coordinate-descent candidates around the current value of
 * one key: every grid point inside bounds, in ascending order. The same
 * evidence always produces the same candidate list - no RNG anywhere.
 */
export function candidatesFor(key: ParamKey, current: number): number[] {
  const spec = PARAM_SPEC[key]
  const values: number[] = []
  for (let v = spec.min; v <= spec.max + spec.step / 2; v += spec.step) {
    const rounded = Math.round(v * 1000) / 1000
    if (rounded !== current && rounded >= spec.min && rounded <= spec.max) {
      values.push(rounded)
    }
  }
  return values
}

// -- extractor suspension flags (docs/SELF-TUNING.md §11b) ---------------
// 0/1 flags stored in the same params table as the scoring scalars:
// generation-stamped, auditable, restorable by autotune reset - a flag
// in existing storage, never a schema change and never a delete. They
// live outside PARAM_SPEC, so the optimizer's coordinate descent (which
// iterates SPEC keys only) can never touch them.

const FLAG_PREFIX = "extractor:"
const FLAG_SUFFIX = ":suspended"

export function extractorFlagKey(name: string): string {
  return `${FLAG_PREFIX}${name}${FLAG_SUFFIX}`
}

/** names of extractors currently suspended for new captures */
export function suspendedExtractors(storage: Pick<Storage, "listParams">): Set<string> {
  const out = new Set<string>()
  try {
    for (const row of storage.listParams()) {
      if (row.key.startsWith(FLAG_PREFIX) && row.key.endsWith(FLAG_SUFFIX) && row.value === 1) {
        out.add(row.key.slice(FLAG_PREFIX.length, -FLAG_SUFFIX.length))
      }
    }
  } catch {
    // the evidence store must never break capture
  }
  return out
}

/** flip one suspension flag; a no-op when the value is already correct */
export function setExtractorSuspended(
  storage: Pick<Storage, "listParams" | "setParams">,
  name: string,
  suspended: boolean,
): void {
  try {
    const key = extractorFlagKey(name)
    const want = suspended ? 1 : 0
    const current = storage.listParams().find((r) => r.key === key)?.value
    if (current === want) return
    storage.setParams([{ key, value: want, updatedBy: "autotune" }])
  } catch {
    // evidence writes are best-effort; capture must keep working
  }
}

/**
 * Every existing suspension flag written back to 0 - appended to the
 * autotune reset so `geoplana autotune --reset` restores suspended
 * extractors together with the scoring defaults, in one generation.
 */
export function extractorSuspensionResets(storage: Pick<Storage, "listParams">): ParamWrite[] {
  try {
    return storage
      .listParams()
      .filter((r) => r.key.startsWith(FLAG_PREFIX) && r.key.endsWith(FLAG_SUFFIX))
      .map((r) => ({ key: r.key, value: 0, updatedBy: "user" }))
  } catch {
    return []
  }
}
