// Influence edges for the session flow (docs/FLOW-DESIGN.md).
//
// An edge is a TEMPORAL ASSOCIATION, never a causal claim. It fires only
// when every condition holds:
//   1. same session (the caller guarantees it - nodes come from one
//      sessionFlow call);
//   2. the recall happened at or before the decision;
//   3. the decision's capture turn (sourceEpisodeId) is at or after the
//      recall, when the decision has one;
//   4. the decision's content shares shingle overlap >= 0.10 with at
//      least one memory the recall surfaced.
// Each decision keeps only its single best edge (max overlap, earliest
// recall on ties) so a busy session cannot flood the view.
import type { FlowNode, Storage } from "../storage/storage.js"
import { overlapCoefficient, shingles } from "./similarity.js"

export interface FlowEdge {
  type: "influence"
  from: string
  to: string
  /** shingle overlap behind the association - displayed next to the edge */
  overlap: number
}

const MIN_OVERLAP = 0.1

export function influenceEdges(storage: Storage, nodes: FlowNode[]): FlowEdge[] {
  const recalls = nodes.filter(
    (n): n is Extract<FlowNode, { kind: "recall" }> => n.kind === "recall",
  )
  const decisions = nodes.filter(
    (n): n is Extract<FlowNode, { kind: "decision" }> => n.kind === "decision",
  )
  if (recalls.length === 0 || decisions.length === 0) return []

  const captureAt = new Map(
    nodes
      .filter((n): n is Extract<FlowNode, { kind: "capture" }> => n.kind === "capture")
      .map((n) => [n.id.slice(2), n.at]),
  )
  const contentCache = new Map<string, string>()
  const contentOf = (id: string): string => {
    let content = contentCache.get(id)
    if (content === undefined) {
      content = storage.getMemory(id)?.content ?? ""
      contentCache.set(id, content)
    }
    return content
  }
  const hitShingles = new Map<string, Set<string>>()
  const shinglesOf = (id: string): Set<string> => {
    let set = hitShingles.get(id)
    if (!set) {
      set = shingles(contentOf(id))
      hitShingles.set(id, set)
    }
    return set
  }

  const edges: FlowEdge[] = []
  for (const decision of decisions) {
    const decisionShingles = shingles(decision.text)
    if (decisionShingles.size === 0) continue
    const sourceAt = decision.sourceEpisodeId ? captureAt.get(decision.sourceEpisodeId) : undefined
    let best: { recallId: string; at: number; overlap: number } | null = null
    for (const recall of recalls) {
      if (recall.at > decision.at) continue
      if (sourceAt !== undefined && sourceAt < recall.at) continue
      let overlap = 0
      for (const hit of recall.hits) {
        if (!hit.id) continue
        const value = overlapCoefficient(decisionShingles, shinglesOf(hit.id))
        if (value > overlap) overlap = value
      }
      if (overlap < MIN_OVERLAP) continue
      if (!best || overlap > best.overlap || (overlap === best.overlap && recall.at < best.at)) {
        best = { recallId: recall.id, at: recall.at, overlap }
      }
    }
    if (best) {
      edges.push({
        type: "influence",
        from: best.recallId,
        to: decision.id,
        overlap: Math.round(best.overlap * 100) / 100,
      })
    }
  }
  return edges
}
