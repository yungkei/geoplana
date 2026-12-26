import type { Episode, SaveMemoryInput } from "../types.js"
import { cleanStatement, isErrorFragment } from "./statement.js"

/**
 * Deterministic structured extractors (Compact-Bench: mechanical extraction
 * retains ~79% of recurring details vs ~16% for freeform LLM summaries).
 * Each returns zero or more memory candidates derived from a raw episode.
 */
export type Extractor = (episode: Episode) => SaveMemoryInput[]

/**
 * Roles whose text is the agent's own narration rather than the user's
 * words. The keyword patterns below match any sentence that contains
 * "decided" or "always" - including the agent documenting its own work
 * ("改为路径无关：...") and quoted documentation. Only what the user said
 * carries durable authority.
 */
const NON_USER_ROLES = new Set(["assistant", "tool", "system", "model", "synthetic"])

const ROLE_PREFIX = /^(user|assistant|tool|system|model|unknown):/i

/** The role that produced an episode, when the content carries one. */
export function episodeRole(episode: Episode): string | undefined {
  const meta = episode.metadata.role
  if (typeof meta === "string" && meta.trim()) return meta.trim().toLowerCase()
  const match = ROLE_PREFIX.exec(episode.content)
  return match?.[1]?.toLowerCase()
}

/**
 * Is this episode the user's own words? Episodes without role information
 * count as the user's: a direct capture carries no role, and refusing to
 * extract from it would silently disable the extractors.
 */
/**
 * Harness-injected envelopes (background task results, system reminders,
 * slash-command wrappers) sometimes arrive in OpenCode with role "user" or
 * "synthetic". They are host plumbing, never the user's own voice and never
 * a human question for Q&A pairing.
 */
export function isHarnessEnvelope(text: string): boolean {
  const body = text
    .trim()
    .replace(/^(?:user|synthetic|system|assistant|tool):\s*/i, "")
    .trim()
  return /^<(?:background-result|system-reminder|command-message|local-command-stdout)\b/i.test(
    body,
  )
}

export function isUserVoice(episode: Episode): boolean {
  const role = episodeRole(episode)
  if (isHarnessEnvelope(episode.content)) return false
  if (!role) return true
  return !NON_USER_ROLES.has(role)
}

/** Proposal length beyond this is never trusted to blind auto-approval (no mid-sentence slicing). */
export const APPROVAL_PROPOSAL_MAX_CHARS = 600

/**
 * Is an assistant message a status report / delivery summary rather than a
 * decision proposal? Users reply "好" to both; treating a completion table as
 * a decision polluted project scopes in the real store (2026-12 audit).
 */
export function isStatusReportProposal(text: string): boolean {
  // unwrap the approval memory wrapper too, so report markers after it match
  const t = text
    .trim()
    .replace(/^user approved the proposal:\s*/i, "")
    .trim()
  if (!t) return true
  if (isHarnessEnvelope(t)) return true
  // markdown table separator rows or leading section headings / checkmarks
  if (/\|[\s:-]*-{2,}[\s:|-]*\|/.test(t)) return true
  if (/^#{1,6}\s+/m.test(t) || /^[✅✔🎉✓]\s*/u.test(t)) return true
  // completion/summary openers and delivery-list framing
  if (
    /^(?:全部完成|已完成|完成汇报|核实完毕|全部验证通过|验证通过|清理完成|交付清单|改动清单|总结[:：]|Summary\b|All done\b|Done[.!])/i.test(
      t,
    )
  ) {
    return true
  }
  if (t.includes("全部未提交") && t.includes("清单")) return true
  return false
}

/**
 * Pick an assistant message that can legitimately be a user-approved decision
 * proposal, or undefined (NEVER sliced mid-sentence into a fragment).
 */
export function pickApprovableProposal(text: string | undefined): string | undefined {
  if (!text) return undefined
  const t = text.trim()
  if (t.length < 4 || t.length > APPROVAL_PROPOSAL_MAX_CHARS) return undefined
  if (isStatusReportProposal(t)) return undefined
  return t
}

/**
 * Decision triggers.
 *
 * The Chinese forms matter more than they look: the measured gap on a real
 * store was that phrasings like "必须使用 X" and "统一用 Y" - the way people
 * actually state a hard rule - matched nothing, because only 决定/改用/采用/
 * 选择/改为/换成/不再用 were recognised. Longer forms come first so 必须使用
 * wins over 必须用.
 */
const DECISION_PATTERN =
  /(?:决定|改用|采用|选择|改为|换成|不再?用|必须使用|必须用|应该使用|应该用|统一使用|统一用|我们用|咱们用|沿用|decided?|decide to|we'?ll use|switch(?:ed)? to|let's go with)[：:，,\s]?(?<what>[^\n。；;]{4,300})/gi

const ERROR_PATTERN = /(?<err>(?:error|failed|exception|错误|失败|报错)[^\n]{0,200})/gi

/**
 * Tool events are NOT mined into memories.
 *
 * The measured failure this fixes: on a real store, 239 of 320 memories
 * came from tool_event episodes - "Command executed: Set-Location ..." and
 * "Files changed (edit): ...". They are the agent's own activity log, they
 * duplicate what the episode archive already keeps losslessly, and they
 * drown the candidate pool: 73% of them were never read even once, and
 * their presence pushed real memories out of the ranked results.
 *
 * The episode archive remains the right home for them - it is searchable
 * through memory_search (includeEpisodes) and keeps the full record.
 */

/**
 * Replacement language carries the user's authority to retire the old value.
 * A merely similar statement does not: generic conflicts still require an
 * explicit resolution instead of being silently overwritten.
 */
const EXPLICIT_CORRECTION =
  /作废|不再?用|改用|换成|改为|改成|替代|\binstead\b|\bno longer\b|\breplace[ds]?\b|\bswitch(?:ed)? to\b/i

/** message: decision statements expressed in natural language. */
export const decisionExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  if (!isUserVoice(episode)) return []
  const out: SaveMemoryInput[] = []
  const correction =
    episode.metadata.correction === "explicit-user" || EXPLICIT_CORRECTION.test(episode.content)
  const contextTopic =
    typeof episode.metadata.contextTopic === "string" ? episode.metadata.contextTopic.trim() : ""
  const supersedes =
    typeof episode.metadata.supersedes === "string" ? episode.metadata.supersedes : undefined
  DECISION_PATTERN.lastIndex = 0
  let match = DECISION_PATTERN.exec(episode.content)
  while (match !== null) {
    const what = match.groups?.what?.trim()
    if (what && what.length >= 4) {
      // An anaphoric correction ("change that plan to X") borrows the topic
      // and target from one previous user decision. Only the first extracted
      // candidate may carry that link, even if the message matches twice.
      const useContext = out.length === 0 && contextTopic.length > 0
      const statement = cleanStatement(match[0].trim())
      const content = `${useContext ? contextTopic : ""}${statement}`
      out.push({
        namespace: episode.namespace,
        type: "decision",
        // markdown emphasis and code markers are stripped: the statement is
        // stored as plain prose, so it reads the same in every surface
        content,
        summary: (useContext ? content : what).slice(0, 80),
        tags: ["auto:decision"],
        importance: 0.7,
        sourceEpisodeId: episode.id,
        ...(useContext && supersedes ? { supersedes } : {}),
        metadata: {
          sessionId: episode.sessionId,
          ...(correction ? { correction: "explicit-user" } : {}),
          ...(useContext && typeof episode.metadata.contextFromMemoryId === "string"
            ? { contextFromMemoryId: episode.metadata.contextFromMemoryId }
            : {}),
        },
      })
    }
    match = DECISION_PATTERN.exec(episode.content)
  }
  return out
}

/**
 * message: errors worth remembering as lessons.
 *
 * Only single-line reports are kept. Prose that merely mentions the word
 * "error" - a code excerpt, a stack trace quoted in a message - matches the
 * pattern but says nothing worth remembering.
 *
 * Tool events are excluded on purpose: a failed command is the agent's own
 * activity, not a lesson the user stated, and the episode archive keeps it
 * losslessly.
 */
export const errorExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  if (!isUserVoice(episode)) return []
  const out: SaveMemoryInput[] = []
  ERROR_PATTERN.lastIndex = 0
  const match = ERROR_PATTERN.exec(episode.content)
  const err = match?.groups?.err?.trim()
  if (err && isErrorFragment(err)) {
    out.push({
      namespace: episode.namespace,
      type: "error",
      content: cleanStatement(err).slice(0, 300),
      tags: ["auto:error"],
      importance: 0.55,
      sourceEpisodeId: episode.id,
      metadata: { sessionId: episode.sessionId },
    })
  }
  return out
}

/** message: preference/instruction statements worth obeying long-term. */
const PREFERENCE_PATTERN =
  /(?<rule>(?:请)?(?:始终|总是|一直保持|以后都要|不要(?:再)?|别|避免|必须|禁止|优先|不能|不可|不允许|务必|一律|统一使用)[^\n。；;]{2,200}|(?:always|never|prefer(?:red)?|avoid|must not|do not|don'?t|keep using|stick to)\b[^\n.;]{2,200})/gi

export const preferenceExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  if (!isUserVoice(episode)) return []
  const out: SaveMemoryInput[] = []
  PREFERENCE_PATTERN.lastIndex = 0
  let match = PREFERENCE_PATTERN.exec(episode.content)
  while (match !== null) {
    const rule = match.groups?.rule?.trim()
    if (rule && rule.length >= 4) {
      out.push({
        namespace: episode.namespace,
        type: "preference",
        content: cleanStatement(rule),
        summary: rule.slice(0, 80),
        tags: ["auto:preference"],
        importance: 0.65,
        sourceEpisodeId: episode.id,
        metadata: { sessionId: episode.sessionId },
      })
    }
    match = PREFERENCE_PATTERN.exec(episode.content)
  }
  return out
}

/**
 * message: approval-flow decisions (write-path optimization, 2026-12-05).
 *
 * The measured gap: on a real store the decision extractor fired 182 times
 * with zero yield, because real decisions in production are made by terse
 * user confirmations ("好", "可以", "就这么办") answering an assistant
 * proposal - no trigger words, no durable phrasing, invisible to the
 * pattern extractors.
 *
 * The turn-end handler detects the pair (assistant proposal followed by a
 * short user approval) and captures the proposal as an episode carrying
 * metadata.approvedProposal. This extractor turns that confirmation into
 * a decision memory: the user approved it, so it carries user authority
 * even though the words are the assistant's. The pairing is structural
 * (docs/SELF-TUNING.md §11a): the reply need not match any approval
 * word, only the length and false-positive guards.
 */
export const approvalExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  const proposal = episode.metadata.approvedProposal
  if (typeof proposal !== "string" || proposal.trim().length < 4) return []
  return [
    {
      namespace: episode.namespace,
      type: "decision",
      content: cleanStatement(`user approved the proposal: ${proposal.trim()}`),
      summary: proposal.trim().slice(0, 80),
      tags: ["auto:approval"],
      importance: 0.65,
      sourceEpisodeId: episode.id,
      metadata: {
        sessionId: episode.sessionId,
        // which pairing path fired (structural vs wordlist) - the two
        // paths stay separable in the evidence (docs/SELF-TUNING.md §11a)
        ...(typeof episode.metadata.approvalSource === "string"
          ? { approvalSource: episode.metadata.approvalSource }
          : {}),
      },
    },
  ]
}

/** replies longer than this are substantive even when they look agreeable */
const STRUCTURAL_APPROVAL_MAX_CHARS = 12

/**
 * Structural approval guards (docs/SELF-TUNING.md §11a): a short reply
 * that asks, objects, hesitates or states its own rule is a new utterance,
 * not an approval of the preceding proposal.
 */
const STRUCTURAL_REJECT =
  /[?？]|\bbut\b|\bhowever\b|\bwait\b|但是|不过|然而|等等?|等一下|稍等|先别|别急|停|稍后|回头|hold on|为什么|为何|怎么|怎样|什么|哪个|吗$|呢$|换个|看看|再试|重试|重跑|跑一下|试一下|截图|下一个/i

/**
 * Is this user reply a structural approval of the preceding assistant
 * proposal? Deliberately word-independent: production decisions arrive as
 * terse confirmations no word list can cover (the decision extractor fired
 * 182 times with zero yield on a real store). The guards keep the false
 * positive rate down; the word-list path in the turn-end handler stays for
 * confirmations the length limit would reject.
 */
export function isStructuralApproval(text: string): boolean {
  const t = text.trim()
  if (!t || t.length > STRUCTURAL_APPROVAL_MAX_CHARS) return false
  if (STRUCTURAL_REJECT.test(t)) return false
  // a reply carrying its own extraction trigger states a new rule or
  // error - the pattern extractor owns it, it is not an approval
  DECISION_PATTERN.lastIndex = 0
  PREFERENCE_PATTERN.lastIndex = 0
  ERROR_PATTERN.lastIndex = 0
  return !DECISION_PATTERN.test(t) && !PREFERENCE_PATTERN.test(t) && !ERROR_PATTERN.test(t)
}

/** message: compaction_snapshot: index the snapshot as a context memory. */
export const compactionExtractor: Extractor = (episode) => {
  if (episode.kind !== "compaction_snapshot") return []
  const tokens = episode.metadata.tokens
  return [
    {
      namespace: episode.namespace,
      type: "context",
      content: `Compaction snapshot (session ${episode.sessionId ?? "?"}${
        typeof tokens === "number" ? `, ~${tokens} tokens` : ""
      }). Full transcript archived in episode ${episode.id}.`,
      summary: "Full pre-compaction conversation archived losslessly",
      tags: ["auto:compaction"],
      importance: 0.6,
      sourceEpisodeId: episode.id,
      metadata: { sessionId: episode.sessionId },
    },
  ]
}

/**
 * message: AI-derived conclusions (user decision 2026-12-15).
 *
 * Not every durable memory is the user's own sentence: an agent's reasoned
 * conclusion the conversation builds on is real value too ("有些是上下文
 * AI 下的决策"). These candidates carry provenance "ai_derived" and start
 * at LOW confidence in SESSION scope - promotion to a shared scope is
 * earned by usage evidence (recall + useful feedback), never by approval
 * prompts ("提取记忆决策不应该要人介入"). Only assistant/model messages
 * are mined, and only through the same decision triggers, so generic
 * narration without a decision statement produces nothing.
 */
export const aiDerivedExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  const role = episodeRole(episode)
  if (role !== "assistant" && role !== "model") return []
  const out: SaveMemoryInput[] = []
  DECISION_PATTERN.lastIndex = 0
  let match = DECISION_PATTERN.exec(episode.content)
  while (match !== null) {
    const what = match.groups?.what?.trim()
    if (what && what.length >= 8) {
      out.push({
        namespace: episode.namespace,
        type: "decision",
        content: cleanStatement(match[0].trim()),
        summary: what.slice(0, 80),
        tags: ["auto:ai-derived"],
        importance: 0.4,
        sourceEpisodeId: episode.id,
        metadata: {
          sessionId: episode.sessionId,
          provenance: "ai_derived",
          confidence: 0.4,
          aiUsefulEvidence: 0,
          ...(episode.metadata.projectDir ? { projectDir: episode.metadata.projectDir } : {}),
        },
      })
    }
    match = DECISION_PATTERN.exec(episode.content)
  }
  return out
}

/**
 * message: Q&A-derived facts (user decision 2026-12-15).
 *
 * "用户的问答会积累记忆产生决策": a user question followed by a
 * substantive assistant answer is itself durable knowledge. The capture
 * pipeline attaches metadata.qaPair when it detects the pair (previous
 * user message in the same session was a question), and this extractor
 * turns it into a fact candidate with provenance "qa_derived" at low
 * confidence in SESSION scope. Like ai_derived, promotion to a shared
 * scope is earned by usage evidence, never by approval prompts.
 */
export const qaDerivedExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  const pair = episode.metadata.qaPair as
    | { question?: unknown; answer?: unknown; questionId?: unknown }
    | undefined
  if (!pair || typeof pair.question !== "string" || typeof pair.answer !== "string") return []
  const question = pair.question.trim()
  const answer = pair.answer.trim()
  if (question.length < 4 || answer.length < 12) return []
  return [
    {
      namespace: episode.namespace,
      type: "fact",
      content: cleanStatement(`Q: ${question}\nA: ${answer}`).slice(0, 600),
      summary: question.slice(0, 80),
      tags: ["auto:qa-derived"],
      importance: 0.4,
      sourceEpisodeId: episode.id,
      metadata: {
        sessionId: episode.sessionId,
        provenance: "qa_derived",
        confidence: 0.4,
        aiUsefulEvidence: 0,
        ...(typeof pair.questionId === "string" ? { qaQuestionId: pair.questionId } : {}),
        ...(episode.metadata.projectDir ? { projectDir: episode.metadata.projectDir } : {}),
      },
    },
  ]
}

/**
 * Canonical extractor names: the metric keys (`extract:<name>`), the
 * suspension flags (`extractor:<name>:suspended`) and the tag map below
 * all agree on these strings. A test asserts they match
 * DEFAULT_EXTRACTORS, so adding an extractor cannot silently miss one of
 * the three surfaces (docs/SELF-TUNING.md §11b).
 */
export const EXTRACTOR_NAMES = [
  "decisionExtractor",
  "preferenceExtractor",
  "errorExtractor",
  "approvalExtractor",
  "compactionExtractor",
  "aiDerivedExtractor",
  "qaDerivedExtractor",
] as const

/** auto:<tag> -> the extractor that produced it (feedback attribution) */
const EXTRACTOR_BY_TAG: Record<string, string> = {
  "auto:decision": "decisionExtractor",
  "auto:preference": "preferenceExtractor",
  "auto:error": "errorExtractor",
  "auto:approval": "approvalExtractor",
  "auto:compaction": "compactionExtractor",
  "auto:ai-derived": "aiDerivedExtractor",
  "auto:qa-derived": "qaDerivedExtractor",
}

/** the extractor a feedback-tagged memory belongs to, when it is one */
export function extractorNameForTag(tag: string): string | undefined {
  return EXTRACTOR_BY_TAG[tag]
}

/**
 * Suspension policy (docs/SELF-TUNING.md §11b): code constants - a
 * threshold and a window, deliberately not PARAM_SPEC entries, so they
 * are outside the optimizer's reach. An extractor with >= threshold
 * useless outcomes and zero useful ones within the window is suspended
 * for new captures; any useful outcome reverses it.
 */
export const SUSPENSION = { threshold: 5, windowDays: 30 } as const

export const DEFAULT_EXTRACTORS: Extractor[] = [
  decisionExtractor,
  preferenceExtractor,
  errorExtractor,
  approvalExtractor,
  compactionExtractor,
  aiDerivedExtractor,
  qaDerivedExtractor,
]
