import { ConfigSchema } from "../config.js"
import type { Storage } from "../storage/storage.js"
import { type ContextBundle, type ContextInput, ContextInputSchema, type Memory } from "../types.js"
import { isExpired } from "./expiry.js"
import { isStatusReportProposal } from "./extractors.js"
import {
  isCreditCooling,
  type RecallConfig,
  recordRecallInjections,
  umpContextOf,
} from "./recall-policy.js"
import { detectCooccurringConflicts } from "./similarity.js"
import { isDurableStatement, isFragmentary } from "./statement.js"
import { neutralizeProtocolTags } from "./text.js"

const TYPE_LABELS: Record<string, string> = {
  fact: "fact",
  preference: "preference",
  decision: "decision",
  context: "context",
  instruction: "instruction",
  error: "error",
}

/**
 * Assembles the context bundle injected at session start
 * (Letta "core tier" inspiration: pinned first, then recent important).
 *
 * Phase 0/C anti-pollution: session-start is a REAL injection surface (in the
 * user's environment it is the primary one), so non-pinned auto-extracted
 * items must be durable complete statements (never status-report summaries
 * or proposed/rejected drafts), and non-exempt injections are recorded in
 * recallCredit so turn-end implicit-credit evaluation can cool repeat junk
 * even when hook `recall` is never called.
 */
export class ContextService {
  constructor(
    private readonly storage: Storage,
    private readonly recallConfig?: RecallConfig,
  ) {}

  build(input: ContextInput): ContextBundle {
    const parsed = ContextInputSchema.parse(input)
    const picked: Memory[] = []
    const seen = new Set<string>()
    const sessionId = parsed.sessionId ?? this.resolveSessionNs(parsed.namespaces)
    let nonPinnedCount = 0

    const push = (m: Memory) => {
      if (seen.has(m.id) || picked.length >= parsed.maxItems) return
      if (!m.pinned && parsed.recentBudget !== undefined && nonPinnedCount >= parsed.recentBudget)
        return
      // an expired time-point memory is not context anymore (expiry.ts);
      // validUntil wins even over a pin - it is the more specific,
      // time-bound instruction of the two
      if (isExpired(m)) return
      // rejected claims are never injected
      if (umpContextOf(m).state === "rejected") return
      // soft cooldown also keeps the startup bundle clean (never deletes)
      if (isCreditCooling(m)) return
      seen.add(m.id)
      if (!m.pinned) nonPinnedCount++
      picked.push(m)
      this.storage.touchMemory(m.id)
    }

    if (parsed.includePinned) {
      for (const m of this.storage.listMemories({
        namespaces: parsed.namespaces,
        pinnedOnly: true,
        limit: parsed.maxItems,
      })) {
        push(m)
      }
    }

    if (parsed.includeRecent) {
      // latest context memory per namespace = "last session state"
      for (const ns of parsed.namespaces) {
        const [latest] = this.storage.listMemories({
          namespaces: [ns],
          types: ["context"],
          limit: 1,
        })
        if (latest) push(latest)
      }
      // recent high-importance decisions / preferences / errors
      const since = Date.now() - 30 * 86_400_000
      for (const m of this.storage.listMemories({
        namespaces: parsed.namespaces,
        types: ["decision", "preference", "instruction", "error"],
        limit: parsed.maxItems * 2,
      })) {
        if (m.importance < 0.6 || m.updatedAt < since) continue
        const isAuto = m.tags.some((t) => t.startsWith("auto:"))
        if (isAuto && !m.pinned) {
          // auto-extracted summaries/proposals must prove they are complete
          // durable statements, not status reports or unsettled proposals
          const st = umpContextOf(m).state
          if (st === "proposed") continue
          if (isStatusReportProposal(m.content)) continue
          if (isFragmentary(m.content) || !isDurableStatement(m.content)) continue
        }
        push(m)
      }
    }

    // implicit credit bookkeeping on the surface that actually injects
    const creditCfg = this.recallConfig ?? ConfigSchema.parse({}).recall
    recordRecallInjections(this.storage, picked, sessionId, creditCfg)

    // read-time annotation: mark co-surfacing conflicting memories
    const conflicts = detectCooccurringConflicts(picked)
    // same disturbance metric as search (docs: CONFLICT-PRECISION F3):
    // the bundle is the once-per-session surface, so its flag rate is the
    // nag frequency users actually feel
    if (conflicts.size > 0) this.storage.recordMetric("conflict:read-flag", conflicts.size)

    const lines = picked.map((m) => {
      const label = TYPE_LABELS[m.type] ?? m.type
      const text = neutralizeProtocolTags(m.summary ?? m.content)
      const flag = conflicts.has(m.id)
        ? ` ⚠️ possible conflict with ${conflicts.get(m.id)!.join(", ")} (consider memory_resolve)`
        : ""
      return `- [${label}] ${text}${m.pinned ? " 📌" : ""}${flag}`
    })

    const text =
      picked.length === 0
        ? ""
        : `<geoplana-memory>\nLong-term memories from geoplana (may be relevant to the current task):\n${lines.join(
            "\n",
          )}\n</geoplana-memory>`

    return {
      text,
      items: picked.map((m) => ({
        id: m.id,
        type: m.type,
        summary: m.summary ?? m.content.slice(0, 80),
        possibleConflictWith: conflicts.get(m.id),
      })),
    }
  }

  private resolveSessionNs(namespaces: string[]): string | undefined {
    const sessionNs = namespaces.find((n) => n.startsWith("session:"))
    return sessionNs ? sessionNs.slice("session:".length) : undefined
  }
}
