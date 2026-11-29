import type { MemoryType } from "../types.js"

// ---------------------------------------------------------------------------
// Recall intent recognition
//
// Pure keyword heuristics: no LLM, no network, no per-install tuning.
// The recall hook classifies the user's prompt and turns the result into a
// soft score boost for the matching memory types at search time (never a
// hard filter, so an intent miss can only re-rank, never hide, a memory).
//
// Keyword lists are matching DATA (like the multilingual FTS dictionary),
// not UI text; English patterns first, then a small Chinese set, so both
// languages benefit. Anything unmatched stays a neutral "lookup".
// ---------------------------------------------------------------------------

export const RECALL_INTENTS = [
  "lookup",
  "decision",
  "preference",
  "procedure",
  "status",
  "error",
] as const
export type RecallIntent = (typeof RECALL_INTENTS)[number]

export interface IntentProfile {
  intent: RecallIntent
  /** memory types that gain a soft score boost for this intent */
  boostTypes?: MemoryType[]
}

interface IntentRule {
  intent: RecallIntent
  boostTypes: MemoryType[]
  pattern: RegExp
}

/**
 * First match wins; ordering encodes precedence (an actionable "why did it
 * fail" reads as error, not decision).
 */
const RULES: IntentRule[] = [
  {
    intent: "error",
    boostTypes: ["error", "fact"],
    pattern:
      /\b(errors?|fail(ed|ing|s|ure)?|bugs?|crash(es|ed)?|broken|exceptions?|tracebacks?|regressions?|not working|does(n'?t| not) work)\b|错误|失败|崩溃|异常|报错|故障|bug/i,
  },
  {
    intent: "status",
    boostTypes: ["context", "decision"],
    pattern:
      /\b(status|progress|continue|resume|where (did|were) we|left off|pick (it )?up|next steps?|so far|currently|ongoing|latest|updated?)\b|进度|状态|继续|接着|下一步|上次|目前|最新/i,
  },
  {
    intent: "decision",
    // decisions and migrations are often recorded as context, not as
    // decision memories - boost both, otherwise a correct context memory
    // gets pushed below unrelated decision-type hits
    boostTypes: ["decision", "context"],
    pattern:
      /\b(why|decisions?|decided|choose|chose|choosing|choices?|instead of|rather than|trade-?offs?|compar(e|ed|ison)|versus|vs\.?|switch(ed|ing)? to|migrat(e|ed|ion)|adopt(ed)?|settle[d]? on|go with)\b|为什么|为何|决定|选择|改成|切换|迁移|对比|比较|采用/i,
  },
  {
    intent: "preference",
    boostTypes: ["preference", "instruction"],
    pattern:
      /\b(preferences?|prefer(red|s)?|always|never|conventions?|guidelines?|style|rules?|standards?|don'?t|do not|avoid|keep using|stick to)\b|偏好|喜欢|总是|从不|不要|避免|规范|约定|风格|保持/i,
  },
  {
    intent: "procedure",
    boostTypes: ["instruction", "fact"],
    pattern:
      /\b(how (to|do|does|can|should|did)|steps?|walkthrough|set ?up|configur(e|ation|ing)|workflow)\b|怎么|如何|怎样|步骤|配置|搭建|安装/i,
  },
]

/** Classify a recall query into an intent profile (neutral lookup by default). */
export function classifyIntent(text: string): IntentProfile {
  const normalized = text.trim().toLowerCase()
  if (!normalized) return { intent: "lookup" }
  for (const rule of RULES) {
    if (rule.pattern.test(normalized)) {
      return { intent: rule.intent, boostTypes: rule.boostTypes }
    }
  }
  return { intent: "lookup" }
}
