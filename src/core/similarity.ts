import type { Memory, MemoryType } from "../types.js"

/**
 * Read-time co-occurrence annotation (no adjudication — marking only).
 * When two active memories of a "single-slot" type (decision/preference/
 * instruction) co-surface in one result set and their contents are similar,
 * they are flagged so the agent can ask the user to resolve them.
 */

/** normalized char shingles (n-grams over whitespace-stripped lowercase) */
export function shingles(text: string, n = 3): Set<string> {
  const chars = [...text.toLowerCase().replace(/\s+/g, "")]
  const out = new Set<string>()
  for (let i = 0; i + n <= chars.length; i++) {
    out.add(chars.slice(i, i + n).join(""))
  }
  return out
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

/**
 * Overlap (Szymkiewicz-Simpson) coefficient: inter / min(|a|, |b|).
 * Better than Jaccard for "same slot, different value" conflicts, where
 * a shared prefix is diluted by differing tails under Jaccard.
 */
export function overlapCoefficient(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / Math.min(a.size, b.size)
}

/** types where two similar active memories usually contradict each other */
export const SINGLE_SLOT_TYPES: ReadonlySet<MemoryType> = new Set([
  "decision",
  "preference",
  "instruction",
])

export const COOCCURRENCE_THRESHOLD = 0.25

/**
 * Write-time thresholds (docs: write-path optimization, 2026-12-05).
 *
 * Measured on the real store: lexical-neighbor conflict reporting produced
 * 204 candidates over 74 saves, and every single resolution was keep-both
 * - a false positive. So the write path uses overlap tiers instead of
 * "any FTS neighbor is a conflict":
 *
 * - >= 0.85: near-duplicate. Same statement restated shorter = merge
 *   (reinforce the existing row); restated richer = auto-supersede (the
 *   elaboration replaces the thin statement; the old row is kept via
 *   supersededBy, never deleted).
 * - >= 0.25: genuine conflict candidate, worth a resolution decision.
 *   Matches the read-time co-occurrence bar: CJK same-slot conflicts
 *   share a short prefix relative to the whole statement ("缓存方案确定
 *   为 Memcached" vs "Valkey" overlaps ~0.29), so a higher bar misses them.
 * - below: lexical neighbor only - topically related noise is dropped
 *   (measured: every resolution of those reports was keep-both).
 */
export const NEAR_DUP_OVERLAP = 0.85
export const CONFLICT_OVERLAP = 0.25

/**
 * Suppression ledger (docs: CONFLICT-PRECISION F1). When the user
 * adjudicates a pair with keep-both, that verdict IS "these coexist fine" -
 * recorded by both memories carrying each other's id in
 * `metadata.conflictSilencedWith`, so neither detector ever reports the
 * pair again. Pair-level and checked in both directions: a never-
 * adjudicated pair is still reported, and a brand-new memory carries no
 * ledger until it is itself adjudicated.
 */
export function isConflictSilenced(a: Memory, b: Memory): boolean {
  const fromA = a.metadata.conflictSilencedWith
  const fromB = b.metadata.conflictSilencedWith
  return (
    (Array.isArray(fromA) && fromA.includes(b.id)) || (Array.isArray(fromB) && fromB.includes(a.id))
  )
}

/**
 * Given a result set, return a map of memory id -> ids it conflicts with.
 * Cheap (shingle Jaccard over the small in-memory set, no extra DB queries).
 */
export function detectCooccurringConflicts(memories: Memory[]): Map<string, string[]> {
  const conflicts = new Map<string, string[]>()
  const candidates = memories.filter((m) => SINGLE_SLOT_TYPES.has(m.type))
  const shingleSets = candidates.map((m) => shingles(m.content))

  const add = (a: string, b: string) => {
    const list = conflicts.get(a) ?? []
    list.push(b)
    conflicts.set(a, list)
  }

  for (let i = 0; i < candidates.length; i++) {
    for (let j = i + 1; j < candidates.length; j++) {
      const a = candidates[i]!
      const b = candidates[j]!
      if (a.namespace !== b.namespace) continue
      if (a.type !== b.type) continue
      if (isConflictSilenced(a, b)) continue
      if (overlapCoefficient(shingleSets[i]!, shingleSets[j]!) >= COOCCURRENCE_THRESHOLD) {
        add(a.id, b.id)
        add(b.id, a.id)
      }
    }
  }
  return conflicts
}
