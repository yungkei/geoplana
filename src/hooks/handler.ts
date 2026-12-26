import { episodeRole, isStructuralApproval, pickApprovableProposal } from "../core/extractors.js"
import type { Geoplana } from "../core/geoplana.js"
import { classifyIntent } from "../core/intent.js"
import {
  applyRecallPolicy,
  buildContextualQuery,
  evaluateImplicitCredit,
  umpContextOf,
} from "../core/recall-policy.js"
import { normalizeProjectDir } from "../core/scope.js"
import { neutralizeProtocolTags } from "../core/text.js"
import type { CaptureConflict } from "../types.js"
import {
  COMPACTION_TEMPLATE,
  type HookEvent,
  type HookPayload,
  type HookResult,
  namespacesFor,
  readTranscript,
} from "./events.js"

/**
 * Universal hook handler — the single implementation of all adapter logic.
 * `geoplana hook <event>` and the opencode shim both delegate here.
 */
export function handleEvent(
  p: Geoplana,
  event: HookEvent,
  payload: HookPayload,
  extras?: { queryVector?: number[] },
): HookResult {
  const start = Date.now()
  try {
    return dispatch(p, event, payload, extras)
  } finally {
    p.storage.recordMetric(`hook:${event}`, Date.now() - start)
  }
}

/**
 * Find an assistant proposal captured by an earlier hook call. The scan is
 * bounded and stops at an intervening user turn, exactly like the in-payload
 * pairing below: an old proposal must not attach itself to a new discussion.
 */
function previousAssistantProposal(p: Geoplana, sessionId?: string): string | undefined {
  if (!sessionId) return undefined
  const recent = p.storage.listEpisodes({ sessionId, kind: "message", limit: 4 })
  for (const episode of recent) {
    const role = episodeRole(episode)
    if (role === "user") break
    if (role === "assistant" || role === "model") {
      const text = episode.content.replace(/^(?:assistant|model):\s*/i, "").trim()
      // nearest assistant message is the one being answered: if it is a
      // status report or oversized, return undefined rather than pairing
      // the user's reply with an older, unrelated proposal
      return pickApprovableProposal(text)
    }
  }
  return undefined
}

function dispatch(
  p: Geoplana,
  event: HookEvent,
  payload: HookPayload,
  extras?: { queryVector?: number[] },
): HookResult {
  const sessionNs = `session:${payload.sessionId ?? "unknown"}`
  // the project directory is recorded on every episode: it is what lets a
  // later session find this project's memories, and what lets a migration
  // attribute memories that were captured before the project was known
  const projectDir = payload.projectDir ? normalizeProjectDir(payload.projectDir) : undefined
  const meta = { agent: payload.agent, ...(projectDir ? { projectDir } : {}) }
  const namespaces =
    payload.namespaces && payload.namespaces.length > 0
      ? payload.namespaces
      : namespacesFor(projectDir, payload.sessionId)

  switch (event) {
    case "session-start": {
      const bundle = p.context.build({
        namespaces,
        maxItems: 20,
        sessionId: payload.sessionId,
        recentBudget: p.config.recall.sessionStartRecentLimit,
      })
      return { text: bundle.text, json: { items: bundle.items.length } }
    }

    case "recall": {
      const userText = payload.userText ?? ""
      if (userText.trim()) {
        // capture the user message itself (lossless layer)
        p.capture.capture({
          namespace: sessionNs,
          sessionId: payload.sessionId,
          kind: "message",
          content: `user: ${userText}`,
          metadata: { ...meta, role: "user" },
          extract: true,
        })
      }
      if (userText.trim().length < 8) {
        // too short to search: this is a skip, not a failed recall. Counting
        // it as a zero-hit sample would bias the production zero-hit rate,
        // which is the metric used to judge search investments.
        p.storage.recordMetric("hook:recall:skipped", 1)
        return { json: { hits: 0, skipped: true } }
      }
      // intent recognition: classify the prompt, soft-boost matching types
      const profile = classifyIntent(userText)
      const recall = p.config.recall
      // contextualize deictic prompts ("那个方案...") with session entities;
      // explicit new-topic queries pass through unchanged
      const { searchText, evidenceTokens } = buildContextualQuery(
        p.storage,
        payload.sessionId,
        userText.slice(0, 500),
        recall,
      )
      // fetch a wider pool than limit so cooled-down and abstained items
      // cannot crowd out relevant ones; policy decides what is injected
      const searchLimit = Math.min(20, Math.max(recall.limit, recall.limit * 4))
      const rawHits = p.search.search(
        {
          query: searchText,
          namespaces,
          limit: searchLimit,
          includeEpisodes: false,
          boostTypes: recall.intent ? profile.boostTypes : undefined,
          // the query log attributes this search to the session, so the
          // outcome attribution can tell it apart from other sessions
          sessionId: payload.sessionId,
        },
        // hybrid read path: the async hook shell prefetched this vector;
        // without it the recall stays lexical-only
        { queryVector: extras?.queryVector },
      )
      const hits = applyRecallPolicy(p.storage, rawHits, {
        config: recall,
        limit: recall.limit,
        sessionId: payload.sessionId,
        query: searchText,
        evidenceTokens,
      })
      // outcome metric: memories actually injected per recall — the zero-hit
      // rate over time is the signal for/against retrieval investments
      p.storage.recordMetric("hook:recall:hits", hits.length)
      if (hits.length === 0) return { json: { hits: 0, intent: profile.intent } }
      // recall.notice: make the middleware's work visible to the user -
      // one short stderr line, never on stdout (hook JSON stays clean)
      if (p.config.recall.notice) console.error(`[geoplana] recalled ${hits.length} memories`)
      // the id rides along with each line: without it the agent has no way
      // to call memory_feedback on an injected hit, so outcomes were never
      // labeled and the self-tuning evidence gate could never open
      const lines = hits
        .map((h) => {
          if (!h.memory) return `- ${neutralizeProtocolTags(h.snippet)}`
          const uc = umpContextOf(h.memory)
          const appliesRaw = uc.appliesWhen
            ? neutralizeProtocolTags(uc.appliesWhen.slice(0, 80))
            : ""
          const applies = appliesRaw ? ` [applies: ${appliesRaw}]` : ""
          const text = neutralizeProtocolTags(h.memory.summary ?? h.snippet)
          return `- ${text} (id: ${h.id})${applies}`
        })
        .join("\n")
      return {
        text: `<geoplana-recall>\nRelated memories:\n${lines}\n</geoplana-recall>`,
        json: { hits: hits.length, intent: profile.intent },
      }
    }

    case "turn-end": {
      let captured = 0
      let userTurns = 0
      const assistantTexts: string[] = []
      const conflicts: CaptureConflict[] = []
      const messages = payload.messages ?? []
      // approval-flow pairing: a terse user confirmation ("好", "可以",
      // "就这么办") carries no trigger words for the pattern extractors,
      // but the assistant proposal it answers IS the decision. Pair them
      // here so the approval extractor can mine the confirmed proposal.
      // The reply need not match the word list at all: any short reply
      // that passes the structural guards counts (docs/SELF-TUNING.md
      // §11a), and the two paths are tagged separately in the evidence.
      const APPROVAL =
        /^(好|好的|好吧|可以|行|就这么办|就这么做|同意|OK|ok|okay|yes|是的|对|嗯|确认|批准)[。.!！\s]*$/
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i]!
        if (!m.text?.trim()) continue
        const trimmed = m.text.trim()
        const approvalSource =
          m.role === "user"
            ? APPROVAL.test(trimmed)
              ? "wordlist"
              : isStructuralApproval(trimmed)
                ? "structural"
                : undefined
            : undefined
        // the proposal the user approved: the nearest preceding assistant
        // message in this turn. Long proposals are truncated - the archive
        // keeps the full message losslessly.
        let approvedProposal: string | undefined
        if (approvalSource) {
          for (let j = i - 1; j >= 0; j--) {
            const prev = messages[j]!
            if (prev.role === "assistant" && prev.text?.trim()) {
              // never slice(0,300) a report into a fake proposal: status
              // reports and >600 char texts are rejected whole
              approvedProposal = pickApprovableProposal(prev.text)
              break
            }
            if (prev.role === "user") break // another user turn in between: no clear pairing
          }
          if (!approvedProposal) {
            approvedProposal = previousAssistantProposal(p, payload.sessionId)
          }
        }
        const result = p.capture.capture({
          namespace: sessionNs,
          sessionId: payload.sessionId,
          kind: "message",
          content: `${m.role ?? "unknown"}: ${m.text}`,
          // the role decides whether a sentence is the user's own statement
          // (durable) or the agent's narration (a work log)
          metadata: {
            ...meta,
            role: m.role ?? "unknown",
            ...(approvedProposal ? { approvedProposal, approvalSource } : {}),
          },
          extract: true,
        })
        if (result) conflicts.push(...result.conflicts)
        if (m.role === "user") userTurns++
        if ((m.role === "assistant" || m.role === "model") && m.text.trim())
          assistantTexts.push(m.text)
        captured++
      }
      for (const t of payload.toolEvents ?? []) {
        const result = p.capture.capture({
          namespace: sessionNs,
          sessionId: payload.sessionId,
          kind: "tool_event",
          content: `tool:${t.tool ?? "?"} ${JSON.stringify({
            files: t.files,
            command: t.command,
          })}`,
          metadata: {
            ...meta,
            tool: t.tool,
            files: t.files,
            command: t.command,
            error: t.error,
          },
          extract: true,
        })
        if (result) conflicts.push(...result.conflicts)
        captured++
      }
      // UMP implicit credit: judge pending injections by fresh user turns
      // (robust to PostToolUse adapters firing turn-end repeatedly)
      evaluateImplicitCredit(p.storage, {
        config: p.config.recall,
        sessionId: payload.sessionId,
        userTurns,
        assistantTexts,
      })
      return { json: { captured, ...(conflicts.length > 0 ? { conflicts } : {}) } }
    }

    case "pre-compact": {
      const transcript = payload.transcript ?? readTranscript(payload.transcriptPath)
      if (transcript.trim()) {
        p.capture.capture({
          namespace: sessionNs,
          sessionId: payload.sessionId,
          kind: "compaction_snapshot",
          content: transcript,
          metadata: {
            ...meta,
            tokens: Math.ceil(transcript.length / 4),
          },
          // episode layer already archives the full transcript losslessly;
          // a pointer memory ("Full transcript archived in episode X") is
          // 148 chars of zero information that piles up and dominates
          // memory search (42 in two weeks). No memory row — retrieval
          // goes through the episode FTS index instead.
          extract: false,
        })
      }
      return {
        text: COMPACTION_TEMPLATE,
        json: { snapshotChars: transcript.length },
      }
    }

    case "session-end": {
      p.capture.capture({
        namespace: sessionNs,
        sessionId: payload.sessionId,
        kind: "note",
        content: `session ${payload.sessionId ?? "unknown"} ended at ${new Date().toISOString()}`,
        metadata: { ...meta, event: "session-end" },
        extract: false,
      })
      return { json: { noted: true } }
    }
  }
}
