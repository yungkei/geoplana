import type { MetricRow } from "../storage/storage.js"

export interface PerfSummary {
  event: string
  count: number
  mean: number
  p50: number
  p95: number
  p99: number
  max: number
  /** samples with value 0 — e.g. the zero-hit share for outcome counters */
  zeros: number
}

/** nearest-rank percentile on a sorted-ascending sample list */
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx]!
}

/**
 * Group latency samples by event and compute summary statistics.
 * Used by `geoplana stats --perf`.
 */
export function aggregateMetrics(rows: MetricRow[]): PerfSummary[] {
  const groups = new Map<string, number[]>()
  for (const row of rows) {
    const list = groups.get(row.event) ?? []
    list.push(row.durationMs)
    groups.set(row.event, list)
  }
  return [...groups.entries()]
    .map(([event, durations]) => {
      const sorted = [...durations].sort((a, b) => a - b)
      const sum = sorted.reduce((acc, d) => acc + d, 0)
      return {
        event,
        count: sorted.length,
        mean: sorted.length > 0 ? sum / sorted.length : 0,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        p99: percentile(sorted, 99),
        max: sorted.length > 0 ? sorted[sorted.length - 1]! : 0,
        zeros: sorted.filter((d) => d === 0).length,
      }
    })
    .sort((a, b) => a.event.localeCompare(b.event))
}
