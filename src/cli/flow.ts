// Session flow rendering (docs/FLOW-DESIGN.md): text, JSON and a
// zero-JS HTML vertical flow. Influence associations link to their
// recall node with plain anchors - no scripts anywhere.
import type { FlowEdge } from "../core/flow.js"
import type { FlowNode, SessionFlowResult } from "../storage/storage.js"
import { oneLine, stamp } from "./timeline.js"
import { esc } from "./timeline-html.js"

export type FlowView = Extract<SessionFlowResult, { mode: "flow" }> & { edges: FlowEdge[] }

const OUTCOME_COLOR: Record<string, string> = {
  useful: "#16a34a",
  useless: "#dc2626",
  used: "#9ca3af",
  unlabeled: "#9ca3af",
}

const LEGEND =
  "associated = same session + later capture + lexical overlap - temporal evidence, not causal proof"

export function renderSessionsText(
  result: Extract<SessionFlowResult, { mode: "sessions" }>,
  days: number,
): string {
  if (result.sessions.length === 0) return `no sessions in the last ${days} days\n`
  const lines = [`recent sessions - last ${days} days`, ""]
  for (const s of result.sessions) {
    lines.push(
      `${s.id}  ${stamp(s.startedAt)} .. ${stamp(s.lastAt)}  ${s.events} events, ${s.decisions} decisions`,
    )
  }
  lines.push("", "pick one: geoplana flow --session <id> [--html]")
  return `${lines.join("\n")}\n`
}

export function renderFlowText(view: FlowView): string {
  if (view.nodes.length === 0) return `no events for session ${view.session} in the window\n`
  const byDecision = new Map(view.edges.map((e) => [e.to, e]))
  const atOf = new Map(view.nodes.map((n) => [n.id, n.at]))
  const decisionByRawId = new Map(
    view.nodes
      .filter((n): n is Extract<FlowNode, { kind: "decision" }> => n.kind === "decision")
      .map((n) => [n.id.slice(2), n]),
  )
  const header =
    `session ${view.session}  |  ${view.nodes.length} events` +
    (view.truncated ? " (truncated)" : "") +
    (view.compressedSkipped > 0 ? `, ${view.compressedSkipped} compressed skipped` : "")
  const lines = [header, ""]
  for (const node of view.nodes) {
    if (node.kind === "capture") {
      lines.push(`${stamp(node.at)}  capture(${node.episodeKind})  "${oneLine(node.text, 70)}"`)
    } else if (node.kind === "compact") {
      lines.push(`${stamp(node.at)}  compact    [context snapshot]`)
    } else if (node.kind === "recall") {
      lines.push(`${stamp(node.at)}  recall     "${oneLine(node.query, 60)}"`)
      for (const hit of node.hits.slice(0, 5)) {
        const rated = hit.feedbackAt ? ` @${stamp(hit.feedbackAt)}` : ""
        lines.push(`      ${hit.id}  rank ${hit.rank} ${hit.branch} ${hit.outcome}${rated}`)
      }
      if (node.hits.length > 5) lines.push(`      (+${node.hits.length - 5} more hits)`)
    } else if (node.kind === "correction") {
      lines.push(
        `${stamp(node.at)}  correction(${node.event}) ${node.action}  ${node.ids.join(", ")}`,
      )
      for (const id of node.ids) {
        const decision = decisionByRawId.get(id)
        if (decision)
          lines.push(
            `      corrects ${stamp(decision.at)} decision "${oneLine(decision.text, 50)}"`,
          )
      }
    } else {
      const superseded = node.supersededBy ? " [superseded]" : ""
      lines.push(`${stamp(node.at)}  decision   "${oneLine(node.text, 70)}"${superseded}`)
      const edge = byDecision.get(node.id)
      if (edge) {
        lines.push(
          `      associated with ${stamp(atOf.get(edge.from) ?? 0)} recall (overlap ${edge.overlap.toFixed(2)})`,
        )
      }
    }
  }
  lines.push("", `legend: ${LEGEND}`)
  return `${lines.join("\n")}\n`
}

export function renderFlowHtml(view: FlowView, options: { days: number }): string {
  const byDecision = new Map(view.edges.map((e) => [e.to, e]))
  const atOf = new Map(view.nodes.map((n) => [n.id, n.at]))
  const decisionByRawId = new Map(
    view.nodes
      .filter((n): n is Extract<FlowNode, { kind: "decision" }> => n.kind === "decision")
      .map((n) => [n.id.slice(2), n]),
  )
  const items = view.nodes
    .map((node) => {
      const anchor = `n-${node.id}`
      if (node.kind === "capture") {
        return `<li id="${esc(anchor)}" class="capture"><span class="t">${esc(stamp(node.at))}</span> <strong>${esc(node.episodeKind)}</strong> ${esc(oneLine(node.text, 120))}</li>`
      }
      if (node.kind === "compact") {
        return `<li id="${esc(anchor)}" class="compact"><span class="t">${esc(stamp(node.at))}</span> context snapshot - the agent compacted here</li>`
      }
      if (node.kind === "recall") {
        const visible = node.hits.slice(0, 5)
        const hitHtml = (hit: (typeof node.hits)[number]): string =>
          `<span class="hit"><span class="swatch" style="background:${OUTCOME_COLOR[hit.outcome] ?? "#9ca3af"}"></span>${esc(hit.id)} rank ${hit.rank} ${esc(hit.branch)} ${esc(hit.outcome)}${hit.feedbackAt ? ` <span class="t">@${esc(stamp(hit.feedbackAt))}</span>` : ""}</span>`
        const more =
          node.hits.length > 5
            ? `<details><summary>+${node.hits.length - 5} more hits</summary>${node.hits.slice(5).map(hitHtml).join(" ")}</details>`
            : ""
        return `<li id="${esc(anchor)}" class="recall"><span class="t">${esc(stamp(node.at))}</span> <strong>recall</strong> "${esc(oneLine(node.query, 90))}"<div class="hits">${visible.map(hitHtml).join(" ")}${more}</div></li>`
      }
      if (node.kind === "correction") {
        const links = node.ids
          .map((id) => {
            const decision = decisionByRawId.get(id)
            return decision
              ? `<a href="#${esc(`n-m:${id}`)}">corrects ${esc(stamp(decision.at))} decision</a>`
              : esc(id)
          })
          .join(" | ")
        return `<li id="${esc(anchor)}" class="correction"><span class="t">${esc(stamp(node.at))}</span> <strong>correction</strong> ${esc(node.event)} ${esc(node.action)}<div class="corr">${links}</div></li>`
      }
      const superseded = node.supersededBy ? " [superseded]" : ""
      const edge = byDecision.get(node.id)
      const assoc = edge
        ? `<div class="assoc">&#8627; associated with <a href="#${esc(`n-${edge.from}`)}">${esc(stamp(atOf.get(edge.from) ?? 0))} recall</a> (overlap ${edge.overlap.toFixed(2)})</div>`
        : ""
      return `<li id="${esc(anchor)}" class="decision"><span class="t">${esc(stamp(node.at))}</span> <strong>decision</strong> ${esc(oneLine(node.text, 120))}${esc(superseded)}${assoc}</li>`
    })
    .join("\n")

  const body =
    view.nodes.length === 0
      ? `<p class="empty">no events for session ${esc(view.session)} in the window</p>`
      : `<ol class="flow">${items}</ol>`

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>geoplana session flow</title>
<style>
  body { font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; margin: 40px auto; max-width: 1040px; padding: 0 20px; color: #111827; background: #f6f7f9; line-height: 1.55; }
  h1 { font-size: 24px; font-weight: 650; letter-spacing: -0.02em; margin: 0 0 6px; }
  h1::after { content: ""; display: block; width: 44px; height: 3px; border-radius: 2px; background: #2563eb; margin-top: 10px; }
  .meta { color: #6b7280; font-size: 12px; margin: 0 0 18px; }
  .flow { list-style: none; margin: 0; padding: 0; }
  .flow li { background: #fff; border: 1px solid #eceef1; border-left-width: 4px; border-radius: 12px; box-shadow: 0 1px 3px rgba(16, 24, 40, 0.05); padding: 12px 16px; margin-bottom: 10px; font-size: 13px; }
  .flow li.capture { border-left-color: #9ca3af; }
  .flow li.recall { border-left-color: #2563eb; }
  .flow li.decision { border-left-color: #16a34a; }
  .flow li.correction { border-left-color: #d97706; }
  .corr { margin-top: 6px; color: #92400e; font-size: 12px; }
  .corr a { color: #2563eb; }
  .flow li.compact { border-left-color: #d1d5db; color: #6b7280; }
  .t { color: #6b7280; font-size: 12px; margin-right: 6px; }
  .hits { margin-top: 6px; font-size: 12px; }
  .hit { display: inline-block; background: #f3f4f6; border-radius: 4px; padding: 2px 8px; margin: 2px 6px 2px 0; }
  .assoc { margin-top: 6px; color: #166534; font-size: 12px; border-top: 1px dashed #86efac; padding-top: 6px; }
  .assoc a { color: #2563eb; }
  .legend { color: #6b7280; font-size: 12px; margin-top: 16px; }
  .empty { color: #6b7280; }
  .swatch { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 4px; }
  summary { cursor: pointer; color: #2563eb; font-size: 12px; }
</style>
</head>
<body>
<h1>session flow</h1>
<p class="meta">${esc(view.session)} | last ${options.days} days | ${view.nodes.length} events${view.truncated ? " (truncated)" : ""}${view.compressedSkipped > 0 ? ` | ${view.compressedSkipped} compressed skipped` : ""}</p>
${body}
<p class="legend">${esc(LEGEND)}</p>
</body>
</html>
`
}
