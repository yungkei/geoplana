import type { MetricRow } from "../storage/storage.js"
import { EXTRACTOR_NAMES } from "./extractors.js"

/**
 * What a metric row measures.
 *
 * - `latency`: the value is a duration in milliseconds
 * - `counter`: the value is an outcome count (hits, conflicts, ...)
 *
 * Both live in the same table and column, so the kind has to be explicit -
 * otherwise "p95 = 1" means "1 ms" for one event and "1 hit" for another.
 */
export type MetricKind = "latency" | "counter"

/**
 * Events that record an outcome count rather than a duration.
 * Kept as a set (not a schema column) so the metric table stays unchanged.
 */
const STATIC_COUNTER_EVENTS = [
  /** hits returned per recall */
  "hook:recall:hits",
  /** prompts too short to search */
  "hook:recall:skipped",
  /** hits returned per search */
  "search:hits",
  /** conflicting memories reported per save */
  "save:conflicts",
  /**
   * a surfaced memory was used (explicit feedback or a deliberate fetch);
   * the value is the rank it had in the search that surfaced it
   */
  "recall:used",
  /** explicit per-memory feedback */
  "feedback:useful",
  "feedback:useless",
  /** promotion gate: a durable statement reached a shared scope */
  "promote:shared",
  /**
   * legacy: fragment blocked from shared promotion (kept in session).
   * Superseded by extract:blocked:fragment; kept so old metric rows still
   * classify as counters in stats --perf.
   */
  "promote:blocked",
  /** promotion gate: the source episode recorded no user voice (no/unknown role) */
  "promote:blocked:role",
  /** extraction gate: an auto-extracted fragment was dropped before storage */
  "extract:blocked:fragment",
  /** a memory past its metadata.validUntil deadline was skipped at recall */
  "recall:expired",
  /** UMP implicit credit: injections recorded / positively used / windows ignored / cooldowns entered */
  "recall:implicit:injected",
  "recall:implicit:used",
  "recall:implicit:ignored",
  "recall:implicit:cooldown",
  /** UMP consolidation apply outcomes and idempotency/validation counters */
  "ump:ops:applied",
  "ump:ops:superseded",
  "ump:ops:updated",
  "ump:ops:noop",
  "ump:ops:rejected",
  "ump:apply:batchInvalid",
  "ump:apply:duplicateBatch",
  "capture:extractSuppressed",
  /** an exact-duplicate save was merged into the existing memory */
  "save:merged",
  /** a save replaced an older memory (churn) */
  "save:supersedes",
  /** conflict resolutions per action - the conflict-detection precision */
  "resolve:keep-new",
  "resolve:keep-old",
  "resolve:keep-both",
  /** retention activity per GC run */
  "gc:compressed",
  "gc:coldExported",
  "gc:evicted",
  "gc:activityLogs",
  "gc:metricsPruned",
]

/**
 * Per-extractor events, derived from the extractor names so a new
 * extractor joins every metric surface with one edit
 * (docs/SELF-TUNING.md §11b):
 *
 * - `extract:<name>`: candidates the extractor produced per episode
 * - `extract:<name>:useful|useless`: feedback outcomes on its memories
 * - `extract:<name>:suspended`: capture runs the suspension skipped
 */
const EXTRACTOR_COUNTER_EVENTS = EXTRACTOR_NAMES.flatMap((name) => [
  `extract:${name}`,
  `extract:${name}:useful`,
  `extract:${name}:useless`,
  `extract:${name}:suspended`,
])

export const COUNTER_EVENTS = new Set([...STATIC_COUNTER_EVENTS, ...EXTRACTOR_COUNTER_EVENTS])

export function metricKind(event: string): MetricKind {
  return COUNTER_EVENTS.has(event) ? "counter" : "latency"
}

export interface PerfSummary {
  event: string
  kind: MetricKind
  /** unit of the measured value: "ms" for latency, "count" for counters */
  unit: "ms" | "count"
  count: number
  /** mean of the measured values (rounded to 2 decimals) */
  mean: number
  min: number
  p50: number
  p95: number
  p99: number
  max: number
  /** counter events only: samples with value 0 (e.g. recalls that found nothing) */
  zeros?: number
  /** counter events only: share of samples with value 0 (0..1) */
  zeroRate?: number
}

/** nearest-rank percentile on a sorted-ascending sample list */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * Group metric samples by event and compute summary statistics.
 * Used by `geoplana stats --perf` and the `memory_stats` MCP tool.
 *
 * Latency events report duration percentiles; counter events report the
 * outcome distribution plus the zero rate, which is the production signal
 * for recall quality (a rising zero rate means the retrieval is missing).
 */
export function aggregateMetrics(rows: MetricRow[]): PerfSummary[] {
  const groups = new Map<string, number[]>()
  for (const row of rows) {
    const list = groups.get(row.event) ?? []
    list.push(row.durationMs)
    groups.set(row.event, list)
  }
  return [...groups.entries()]
    .map(([event, values]) => {
      const sorted = [...values].sort((a, b) => a - b)
      const sum = sorted.reduce((acc, v) => acc + v, 0)
      const kind = metricKind(event)
      const summary: PerfSummary = {
        event,
        kind,
        unit: kind === "counter" ? "count" : "ms",
        count: sorted.length,
        mean: round2(sorted.length > 0 ? sum / sorted.length : 0),
        min: sorted.length > 0 ? sorted[0]! : 0,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        p99: percentile(sorted, 99),
        max: sorted.length > 0 ? sorted[sorted.length - 1]! : 0,
      }
      if (kind === "counter") {
        const zeros = sorted.filter((v) => v === 0).length
        summary.zeros = zeros
        summary.zeroRate = round2(sorted.length > 0 ? zeros / sorted.length : 0)
      }
      return summary
    })
    .sort((a, b) => a.event.localeCompare(b.event))
}
