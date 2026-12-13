// Timeline rendering (docs/TIMELINE-DESIGN.md): pure functions over the
// storage result, kept apart from the command definition so unit tests
// can exercise them without spawning the CLI.
import type { DecisionTimelineResult } from "../storage/storage.js"

export interface TimelineSummary {
  decisions: number
  recalls: number
  useful: number
  useless: number
  /** recalls without an explicit useful/useless rating (includes used-only) */
  unlabeled: number
}

export function summarize(result: DecisionTimelineResult): TimelineSummary {
  const summary: TimelineSummary = { decisions: 0, recalls: 0, useful: 0, useless: 0, unlabeled: 0 }
  summary.decisions = result.decisions.length
  for (const entry of result.decisions) {
    for (const recall of entry.recalls) {
      summary.recalls++
      if (recall.outcome === "useful") summary.useful++
      else if (recall.outcome === "useless") summary.useless++
      else summary.unlabeled++
    }
  }
  return summary
}

/** --json shape: the same data the text view renders, nothing recomputed */
export function timelineJson(
  result: DecisionTimelineResult,
  days: number,
  sinceMs: number,
): Record<string, unknown> {
  return {
    window: { days, sinceMs },
    decisions: result.decisions.map((entry) => ({
      id: entry.memory.id,
      createdAt: entry.memory.createdAt,
      text: entry.memory.content,
      superseded: entry.memory.supersededBy !== null,
      recalled: entry.recalls.length > 0,
      recalls: entry.recalls,
    })),
    summary: { ...summarize(result), compressedSkipped: result.compressedSkipped },
  }
}

/** user content is one line per entry: newlines collapse, long text clips */
export function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat
}

/** local MM-DD HH:mm - display only; ordering never depends on this */
export function stamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, "0")
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function renderTimeline(
  result: DecisionTimelineResult,
  options: { days: number; queryLog: boolean; type?: string },
): string {
  const { days } = options
  if (result.decisions.length === 0) return `no decision memories in the last ${days} days\n`

  const heading =
    options.type && options.type !== "decision" ? `${options.type} timeline` : "decision timeline"
  const summary = summarize(result)
  const labeled = summary.useful + summary.useless
  const lines: string[] = [
    `${heading} - last ${days} days (${summary.decisions} decisions, ${summary.recalls} queries, ${labeled} labeled)`,
  ]
  if (!options.queryLog) {
    // design rule: never invent recall lines from counters - say why the
    // recall side can only come from history
    lines.push("note: metrics.queryLog is off - no new recall events are being recorded")
  }
  lines.push("")
  for (const entry of result.decisions) {
    const m = entry.memory
    const superseded = m.supersededBy ? " [superseded]" : ""
    lines.push(
      `${m.id.slice(0, 8)}...  ${stamp(m.createdAt)}  ${oneLine(m.content, 60)}${superseded}`,
    )
    if (entry.recalls.length === 0) {
      // the point of the feature: a decision nothing ever surfaced
      lines.push("  (never recalled)")
    }
    for (const recall of entry.recalls) {
      const marker = recall.outcome === "useful" ? "+" : recall.outcome === "useless" ? "-" : "#"
      lines.push(
        `  ${marker}${stamp(recall.at)}  rank ${recall.rank} branch=${recall.branch}  "${oneLine(recall.query, 50)}"`,
      )
    }
  }
  lines.push("")
  lines.push("legend: + useful   - useless   # unlabeled recall")
  const compressed =
    result.compressedSkipped > 0
      ? ` | ${result.compressedSkipped} compressed query logs skipped`
      : ""
  lines.push(
    `summary: ${summary.decisions} decisions | ${summary.recalls} recalls | ${summary.useful} useful | ${summary.useless} useless | ${summary.unlabeled} unlabeled${compressed}`,
  )
  return `${lines.join("\n")}\n`
}
