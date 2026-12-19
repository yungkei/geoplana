// Self-contained HTML reports for the decision timeline: inline CSS +
// SVG, no JavaScript, no external resources (local-first, zero-dep).
//
// Two audiences, two views (user review 2026-12-13):
//   - "user" (default): the value view - decisions recalled, useful
//     outcomes, per-day activity, the most helpful decisions. Positive
//     framing, every number derived from the query log, none invented.
//   - "dev": the troubleshooting view - needs-attention items with full
//     ids + CLI commands, expandable full-query recall tables.
// All user content is HTML-escaped - memory text is untrusted data.
import type { DecisionTimelineResult } from "../storage/storage.js"
import { oneLine, stamp, summarize } from "./timeline.js"

export function esc(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
}

const OUTCOME_COLOR: Record<string, string> = {
  useful: "#16a34a",
  useless: "#dc2626",
  used: "#9ca3af",
  unlabeled: "#9ca3af",
}

const WIDTH = 960
const PAD = 24
const ROW_H = 64

function badge(outcome: string): string {
  const cls = outcome === "useful" ? "good" : outcome === "useless" ? "bad" : "muted"
  return `<span class="badge ${cls}">${esc(outcome)}</span>`
}

function rowSvg(
  entry: DecisionTimelineResult["decisions"][number],
  domain: { t0: number; t1: number },
): string {
  const span = Math.max(1, domain.t1 - domain.t0)
  const x = (t: number): string => (PAD + ((t - domain.t0) / span) * (WIDTH - 2 * PAD)).toFixed(1)
  const axisY = 36
  const day = (ms: number): string => stamp(ms).slice(0, 5) // MM-DD ticks
  const parts: string[] = []
  parts.push(
    `<line x1="${PAD}" y1="${axisY}" x2="${WIDTH - PAD}" y2="${axisY}" stroke="#d1d5db" stroke-width="1"/>`,
  )
  parts.push(
    `<text x="${PAD}" y="${axisY + 16}" font-size="10" fill="#6b7280">${esc(day(domain.t0))}</text>`,
    `<text x="${WIDTH - PAD}" y="${axisY + 16}" font-size="10" fill="#6b7280" text-anchor="end">${esc(day(domain.t1))}</text>`,
  )
  const cx = x(entry.memory.createdAt)
  parts.push(
    `<rect x="${cx}" y="${axisY - 6}" width="9" height="9" transform="rotate(45 ${cx} ${axisY - 2})" fill="#2563eb"><title>captured ${esc(stamp(entry.memory.createdAt))}</title></rect>`,
  )
  for (const recall of entry.recalls) {
    const color = OUTCOME_COLOR[recall.outcome] ?? "#9ca3af"
    const r = recall.rank <= 1 ? 6 : recall.rank <= 3 ? 5 : 4
    const tip = `${recall.outcome} | ${stamp(recall.at)} | rank ${recall.rank} branch=${recall.branch}\n${recall.query}`
    parts.push(
      `<circle cx="${x(recall.at)}" cy="${axisY}" r="${r}" fill="${color}"><title>${esc(tip)}</title></circle>`,
    )
  }
  const label = `${entry.memory.id.slice(0, 8)}...  ${stamp(entry.memory.createdAt)}  ${oneLine(entry.memory.content, 80)}`
  const superseded = entry.memory.supersededBy ? " [superseded]" : ""
  const never = entry.recalls.length === 0 ? "  (never recalled)" : ""
  return `<svg width="${WIDTH}" height="${ROW_H}" viewBox="0 0 ${WIDTH} ${ROW_H}" role="img">
<text x="${PAD}" y="16" font-size="13" fill="#111827">${esc(label)}${esc(superseded)}<tspan fill="#9ca3af">${esc(never)}</tspan></text>
${parts.join("\n")}
</svg>`
}

/** the actionable core: what to review, and the exact command to do it */
function attentionSection(result: DecisionTimelineResult): string {
  const items: string[] = []
  for (const entry of result.decisions) {
    const id = entry.memory.id
    if (entry.recalls.length === 0) {
      items.push(
        `<li><strong>never recalled</strong> - ${esc(oneLine(entry.memory.content, 90))}<br>` +
          `<span class="hint">stored ${esc(stamp(entry.memory.createdAt))}; check its wording or relevance: <code>geoplana get ${esc(id)}</code></span></li>`,
      )
    }
    for (const recall of entry.recalls) {
      if (recall.outcome !== "useless") continue
      items.push(
        `<li><strong>recalled but useless</strong> - ${esc(oneLine(entry.memory.content, 90))}<br>` +
          `<span class="hint">surfaced at rank ${recall.rank} for "${esc(oneLine(recall.query, 70))}" (${esc(stamp(recall.at))}); ` +
          `review: <code>geoplana get ${esc(id)}</code></span></li>`,
      )
    }
  }
  if (items.length === 0) {
    return `<div class="attention ok">no action items: every decision in the window was recalled, none rated useless.</div>`
  }
  return `<div class="attention"><h2>needs attention (${items.length})</h2><ul>${items.join("\n")}</ul></div>`
}

function renderDevHtml(
  result: DecisionTimelineResult,
  options: { days: number; queryLog: boolean; generatedAt?: number },
): string {
  const summary = summarize(result)
  const generatedAt = options.generatedAt ?? Date.now()
  const pct = (part: number, whole: number): string =>
    whole > 0 ? `${Math.round((part / whole) * 100)}%` : "n/a"
  const labeled = summary.useful + summary.useless
  const chips = [
    `${summary.decisions} decisions`,
    `${summary.recalls} recalls`,
    `${summary.useful} useful (${pct(summary.useful, summary.recalls)})`,
    `${summary.useless} useless`,
    `${summary.unlabeled} unlabeled`,
    `label coverage ${pct(labeled, summary.recalls)}`,
    ...(result.compressedSkipped > 0
      ? [`${result.compressedSkipped} compressed logs skipped`]
      : []),
  ]
    .map((c) => `<span class="chip">${esc(c)}</span>`)
    .join(" ")

  let cards = ""
  if (result.decisions.length === 0) {
    cards = `<p class="empty">no decision memories in the last ${options.days} days</p>`
  } else {
    const times = result.decisions.flatMap((entry) => [
      entry.memory.createdAt,
      ...entry.recalls.map((r) => r.at),
    ])
    const domain = { t0: Math.min(...times), t1: Math.max(generatedAt, ...times) }
    cards = result.decisions
      .map((entry) => {
        const recalls = entry.recalls
        const useful = recalls.filter((r) => r.outcome === "useful").length
        const useless = recalls.filter((r) => r.outcome === "useless").length
        const detail =
          recalls.length === 0
            ? ""
            : `<details><summary>${recalls.length} recalls (${useful} useful, ${useless} useless) - full query text</summary>
<table><thead><tr><th>outcome</th><th>time</th><th>rank</th><th>branch</th><th>query</th></tr></thead>
<tbody>${recalls
                .map(
                  (r) =>
                    `<tr><td>${badge(r.outcome)}</td><td>${esc(stamp(r.at))}</td><td>${r.rank}</td><td>${esc(r.branch)}</td><td class="query">${esc(r.query)}</td></tr>`,
                )
                .join("\n")}</tbody></table></details>`
        return `<div class="card">${rowSvg(entry, domain)}${detail}</div>`
      })
      .join("\n")
  }

  const note = options.queryLog
    ? ""
    : `<p class="note">metrics.queryLog is off - no new recall events are being recorded.</p>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>geoplana decision timeline</title>
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; margin: 40px auto; max-width: 1040px; padding: 0 20px; color: #111827; background: #f6f7f9; line-height: 1.55; }
  h1 { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; margin: 0 0 6px; }
  h1::after { content: ""; display: block; width: 44px; height: 3px; border-radius: 2px; background: #2563eb; margin-top: 10px; }
  h2 { font-size: 12px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.08em; color: #4b5563; margin: 0 0 10px; display: flex; align-items: center; gap: 8px; }
  h2::before { content: ""; width: 8px; height: 8px; border-radius: 2px; background: #2563eb; flex: none; }
  .meta { color: #6b7280; font-size: 12px; margin: 0 0 16px; }
  .kpis { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  .chip { background: #fff; border: 1px solid #e5e7eb; border-radius: 10px; padding: 10px 16px; font-size: 13px; font-weight: 600; color: #166534; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.05); font-variant-numeric: tabular-nums; }
  .attention { background: #fffbeb; border: 1px solid #fde68a; border-radius: 14px; box-shadow: 0 1px 3px rgba(16, 24, 40, 0.05); padding: 14px 18px; margin-bottom: 18px; }
  .attention.ok { background: #f0fdf4; border-color: #86efac; color: #166534; padding: 12px 18px; font-size: 13px; }
  .attention ul { margin: 0; padding-left: 20px; font-size: 13px; }
  .attention li { margin-bottom: 10px; }
  .hint { color: #6b7280; font-size: 12px; }
  code { background: #fff; border: 1px solid #e5e7eb; border-radius: 4px; padding: 1px 5px; font-size: 12px; user-select: all; }
  .card { background: #fff; border: 1px solid #eceef1; border-radius: 14px; box-shadow: 0 1px 3px rgba(16, 24, 40, 0.06), 0 1px 2px rgba(16, 24, 40, 0.04); margin-bottom: 14px; padding: 6px 10px 10px; overflow-x: auto; }
  details { margin: 0 16px 4px; font-size: 13px; }
  summary { cursor: pointer; color: #2563eb; font-size: 12px; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; font-size: 12px; }
  th, td { text-align: left; padding: 4px 8px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
  th { color: #6b7280; font-weight: 500; }
  td.query { width: 55%; }
  .badge { display: inline-block; border-radius: 4px; padding: 1px 6px; font-size: 11px; }
  .badge.good { background: #dcfce7; color: #166534; }
  .badge.bad { background: #fee2e2; color: #991b1b; }
  .badge.muted { background: #f3f4f6; color: #6b7280; }
  .legend { color: #6b7280; font-size: 12px; margin-top: 16px; }
  .note { color: #b45309; font-size: 13px; }
  .empty { color: #6b7280; }
  .swatch { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin: 0 4px 0 12px; }
</style>
</head>
<body>
<h1>geoplana decision timeline</h1>
<p class="meta">last ${options.days} days | generated ${esc(stamp(generatedAt))} | hover a dot for a quick tooltip, expand a card for the full recall table</p>
<div class="kpis">${chips}</div>
${note}
${attentionSection(result)}
${cards}
<p class="legend">capture: blue diamond | recall:<span class="swatch" style="background:#16a34a"></span>useful<span class="swatch" style="background:#dc2626"></span>useless<span class="swatch" style="background:#9ca3af"></span>unlabeled | dot size ~ rank</p>
</body>
</html>
`
}

// ---------------------------------------------------------------------------
// user view: the value report - "your memory at work"
// ---------------------------------------------------------------------------

/** recalls stacked per local day: the activity trend at a glance */
function activitySvg(result: DecisionTimelineResult): string {
  const byDay = new Map<
    string,
    { label: string; useful: number; useless: number; unlabeled: number }
  >()
  for (const entry of result.decisions) {
    for (const recall of entry.recalls) {
      const d = new Date(recall.at)
      const pad = (n: number): string => String(n).padStart(2, "0")
      const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
      const bucket = byDay.get(key) ?? {
        label: `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        useful: 0,
        useless: 0,
        unlabeled: 0,
      }
      if (recall.outcome === "useful") bucket.useful++
      else if (recall.outcome === "useless") bucket.useless++
      else bucket.unlabeled++
      byDay.set(key, bucket)
    }
  }
  const days = [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
  if (days.length === 0) return ""
  const max = Math.max(...days.map(([, b]) => b.useful + b.useless + b.unlabeled), 1)
  const slot = Math.min(48, (WIDTH - 2 * PAD) / days.length)
  const barW = Math.min(28, slot - 8)
  const base = 110
  const scale = 80 / max
  const bars = days
    .map(([key, b], i) => {
      const x = (PAD + i * slot + (slot - barW) / 2).toFixed(1)
      const parts: string[] = []
      let y = base
      for (const [count, color] of [
        [b.useful, "#16a34a"],
        [b.useless, "#dc2626"],
        [b.unlabeled, "#9ca3af"],
      ] as const) {
        if (count === 0) continue
        const h = Math.max(2, count * scale)
        y -= h
        parts.push(
          `<rect x="${x}" y="${y.toFixed(1)}" width="${barW}" height="${h.toFixed(1)}" rx="3" fill="${color}"><title>${key}: ${count}</title></rect>`,
        )
      }
      // thin labels every few days so the axis never crowds
      const every = Math.max(1, Math.ceil(days.length / 8))
      if (i % every === 0) {
        parts.push(
          `<text x="${x}" y="${base + 14}" font-size="10" fill="#6b7280">${esc(b.label)}</text>`,
        )
      }
      return parts.join("\n")
    })
    .join("\n")
  return `<svg width="${WIDTH}" height="130" viewBox="0 0 ${WIDTH} 130" role="img">
<line x1="${PAD}" y1="${base}" x2="${WIDTH - PAD}" y2="${base}" stroke="#d1d5db"/>
${bars}
</svg>`
}

function renderUserHtml(
  result: DecisionTimelineResult,
  options: {
    days: number
    queryLog: boolean
    generatedAt?: number
    /** storage-derived continuity evidence (sessions/projects/snapshots) */
    continuity?: { sessions: number; projects: number; snapshots: number }
    /** per-provenance value breakdown (P3) */
    provenance?: Record<
      string,
      { memories: number; recalled: number; recalls: number; useful: number; useless: number }
    >
    /** memory type being reported (default decision) */
    type?: string
  },
): string {
  const summary = summarize(result)
  const generatedAt = options.generatedAt ?? Date.now()
  const pct = (part: number, whole: number): string =>
    whole > 0 ? `${Math.round((part / whole) * 100)}%` : "n/a"
  const labeled = summary.useful + summary.useless
  const recalledDecisions = result.decisions.filter((e) => e.recalls.length > 0).length
  const chips = [
    options.type && options.type !== "decision"
      ? `${summary.decisions} ${options.type} memories saved`
      : `${summary.decisions} decisions saved`,
    `${recalledDecisions} recalled (${pct(recalledDecisions, summary.decisions)})`,
    `${summary.recalls} recalls`,
    `${summary.useful} rated useful (${pct(summary.useful, summary.recalls)})`,
    `label coverage ${pct(labeled, summary.recalls)}`,
  ]
    .map((c) => `<span class="chip">${esc(c)}</span>`)
    .join(" ")

  // most helpful decisions: useful outcomes first, recall volume breaks
  // ties, id keeps it fully deterministic
  const top = result.decisions
    .map((entry) => ({ entry, useful: entry.recalls.filter((r) => r.outcome === "useful").length }))
    .filter((x) => x.entry.recalls.length > 0)
    .sort(
      (a, b) =>
        b.useful - a.useful ||
        b.entry.recalls.length - a.entry.recalls.length ||
        (a.entry.memory.id < b.entry.memory.id ? -1 : 1),
    )
    .slice(0, 5)
  const maxUseful = Math.max(...top.map((x) => x.useful), 1)
  const leaderboard =
    top.length === 0
      ? `<p class="empty">no recalls yet in this window - the report fills in as your agent reuses what you save.</p>`
      : `<ol class="board">${top
          .map(
            ({ entry, useful }) =>
              `<li><div class="row"><span>${esc(oneLine(entry.memory.content, 80))}</span>` +
              `<span class="count">${useful} useful / ${entry.recalls.length} recalls</span></div>` +
              `<div class="track"><div class="bar" style="width:${Math.max(4, Math.round((useful / maxUseful) * 100))}%"></div></div></li>`,
          )
          .join("\n")}</ol>`

  const note = options.queryLog
    ? ""
    : `<p class="note">metrics.queryLog is off - no new recall events are being recorded.</p>`

  // the detail behind "rated useful": which query, when, which decision
  // it surfaced, at what rank - newest first, complete query text
  const usefulEvents = result.decisions
    .flatMap((entry) =>
      entry.recalls
        .filter((r) => r.outcome === "useful")
        .map((r) => ({ recall: r, decision: entry.memory.content })),
    )
    .sort((a, b) => b.recall.at - a.recall.at || (a.recall.query < b.recall.query ? -1 : 1))
  const usefulTable =
    usefulEvents.length === 0
      ? `<p class="empty">no useful-rated recalls yet - label outcomes with memory_feedback and they will show up here.</p>`
      : `<table><thead><tr><th>when</th><th>query</th><th>${options.type && options.type !== "decision" ? `${esc(options.type)} that helped` : "decision that helped"}</th><th>rank</th><th>branch</th></tr></thead>
<tbody>${usefulEvents
          .map(
            ({ recall, decision }) =>
              `<tr><td>${esc(stamp(recall.at))}</td><td class="query">${esc(recall.query)}</td><td>${esc(oneLine(decision, 60))}</td><td>${recall.rank}</td><td>${esc(recall.branch)}</td></tr>`,
          )
          .join("\n")}</tbody></table>`

  // continuity evidence: the middleware has been working all along -
  // sessions/projects covered, compaction rescues, and how old the
  // oldest still-recalled decision is (persistence made tangible)
  let continuityCard = ""
  if (options.continuity) {
    const c = options.continuity
    const recalledAges = result.decisions
      .filter((entry) => entry.recalls.length > 0)
      .map((entry) => entry.memory.createdAt)
    const oldestDays =
      recalledAges.length > 0
        ? Math.max(0, Math.floor((generatedAt - Math.min(...recalledAges)) / 86_400_000))
        : null
    const facts = [
      `your memories worked in ${c.sessions} session${c.sessions === 1 ? "" : "s"}${c.projects > 0 ? ` across ${c.projects} project${c.projects === 1 ? "" : "s"}` : ""}`,
      `${c.snapshots} compaction snapshot${c.snapshots === 1 ? "" : "s"} rescued`,
      oldestDays !== null
        ? `oldest recalled decision: ${oldestDays} day${oldestDays === 1 ? "" : "s"} old`
        : "no recalled decisions yet in this window",
    ]
    continuityCard = `<h2>continuity</h2><div class="card" style="padding-top:16px;padding-bottom:16px"><ul class="facts">${facts.map((f) => `<li>${esc(f)}</li>`).join("")}</ul></div>`
  }

  // P3: value by memory source - are AI/QA-derived memories proving useful?
  let provenanceCard = ""
  if (options.provenance) {
    const rows = Object.entries(options.provenance)
      .filter(([, v]) => v.memories > 0)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, v]) => {
        const rate = v.recalls > 0 ? `${Math.round((v.useful / v.recalls) * 100)}%` : "n/a"
        return `<tr><td>${esc(name)}</td><td>${v.memories}</td><td>${v.recalled}</td><td>${v.recalls}</td><td>${v.useful}</td><td>${v.useless}</td><td>${rate}</td></tr>`
      })
      .join("\n")
    if (rows) {
      provenanceCard = `<h2>memory sources</h2><div class="card" style="padding-top:16px;padding-bottom:16px"><table><thead><tr><th>source</th><th>memories</th><th>recalled</th><th>recalls</th><th>useful</th><th>useless</th><th>useful rate</th></tr></thead><tbody>${rows}</tbody></table></div>`
    }
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>geoplana - your memory at work</title>
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; margin: 40px auto; max-width: 1040px; padding: 0 20px; color: #111827; background: #f6f7f9; line-height: 1.55; }
  h1 { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; margin: 0 0 6px; }
  h1::after { content: ""; display: block; width: 44px; height: 3px; border-radius: 2px; background: #16a34a; margin-top: 10px; }
  h2 { font-size: 12px; font-weight: 650; text-transform: uppercase; letter-spacing: 0.08em; color: #4b5563; margin: 26px 0 10px; display: flex; align-items: center; gap: 8px; }
  h2::before { content: ""; width: 8px; height: 8px; border-radius: 2px; background: #16a34a; flex: none; }
  .meta { color: #6b7280; font-size: 12px; margin: 0 0 16px; }
  .kpis { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 20px; }
  .chip { background: #f0fdf4; border: 1px solid #bbf7d0; color: #166534; border-radius: 10px; padding: 10px 16px; font-size: 13px; font-weight: 600; box-shadow: 0 1px 2px rgba(16, 24, 40, 0.05); font-variant-numeric: tabular-nums; }
  .card { background: #fff; border: 1px solid #eceef1; border-radius: 14px; box-shadow: 0 1px 3px rgba(16, 24, 40, 0.06), 0 1px 2px rgba(16, 24, 40, 0.04); padding: 10px 18px 6px; overflow-x: auto; }
  .board { margin: 0; padding: 0; list-style: none; counter-reset: rank; font-size: 14px; }
  .facts { margin: 0; padding: 0; list-style: none; font-size: 13px; color: #166534; }
  .facts li { margin-bottom: 8px; padding-left: 16px; position: relative; }
  .facts li::before { content: ""; position: absolute; left: 0; top: 7px; width: 6px; height: 6px; border-radius: 2px; background: #16a34a; }
  .board li { counter-increment: rank; margin-bottom: 16px; position: relative; padding-left: 34px; }
  .board li::before { content: counter(rank); position: absolute; left: 0; top: 1px; width: 22px; height: 22px; border-radius: 50%; background: #16a34a; color: #fff; font-size: 12px; font-weight: 650; display: flex; align-items: center; justify-content: center; }
  .row { display: flex; justify-content: space-between; gap: 16px; }
  .count { color: #6b7280; font-size: 12px; white-space: nowrap; }
  .track { background: #f3f4f6; border-radius: 4px; height: 8px; margin-top: 4px; }
  .bar { background: #16a34a; border-radius: 999px; height: 8px; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; padding: 5px 8px; border-bottom: 1px solid #f3f4f6; vertical-align: top; }
  th { color: #6b7280; font-weight: 500; }
  td.query { width: 45%; }
  .legend { color: #6b7280; font-size: 12px; margin-top: 16px; }
  .note { color: #b45309; font-size: 13px; }
  .empty { color: #6b7280; font-size: 13px; }
  .swatch { display: inline-block; width: 10px; height: 10px; border-radius: 50%; margin: 0 4px 0 12px; }
</style>
</head>
<body>
<h1>your memory at work</h1>
<p class="meta">geoplana decision timeline - last ${options.days} days | generated ${esc(stamp(generatedAt))} | every number comes from your local query log</p>
<div class="kpis">${chips}</div>
${note}
<h2>recall activity by day</h2>
<div class="card">${activitySvg(result) || '<p class="empty">no recall events in this window.</p>'}</div>
<h2>most helpful ${options.type && options.type !== "decision" ? `${esc(options.type)} memories` : "decisions"}</h2>
<div class="card" style="padding-top:16px;padding-bottom:16px">${leaderboard}</div>
<h2>useful recalls - which query helped, and when</h2>
<div class="card" style="padding-top:16px;padding-bottom:16px">${usefulTable}</div>
${continuityCard}
${provenanceCard}
<p class="legend">activity bars:<span class="swatch" style="background:#16a34a"></span>useful<span class="swatch" style="background:#dc2626"></span>useless<span class="swatch" style="background:#9ca3af"></span>unlabeled | troubleshooting view: geoplana timeline --html --view dev</p>
</body>
</html>
`
}

/** view dispatcher: "user" (default, value report) or "dev" (troubleshooting) */
export function renderTimelineHtml(
  result: DecisionTimelineResult,
  options: {
    days: number
    queryLog: boolean
    generatedAt?: number
    view?: "user" | "dev"
    continuity?: { sessions: number; projects: number; snapshots: number }
    provenance?: Record<
      string,
      { memories: number; recalled: number; recalls: number; useful: number; useless: number }
    >
    type?: string
  },
): string {
  return options.view === "dev" ? renderDevHtml(result, options) : renderUserHtml(result, options)
}
