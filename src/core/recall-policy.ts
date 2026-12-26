/**
 * UMP read protocol, Phase 0 (deterministic anti-pollution layer).
 *
 * Three mechanisms sit between search() and what actually gets injected:
 *
 * 1. Channel separation: hard rules (instruction) have their own small budget
 *    and cannot crowd out contextual evidence (and vice versa). A session
 *    with fewer rules lends the unused rule budget to context.
 * 2. Absolute evidence gate: a hit must carry real evidence for THIS query
 *    (minCoverage of query content tokens, LIKE literal match, vector match,
 *    or >= minBridge corroborated concept bridges). Relative rank never
 *    admits a weak match, and capture-order neighbours never self-inject.
 *    Returning zero memories is a valid, healthy outcome.
 * 3. Implicit credit: episodic memories (decision/fact/...) must earn their
 *    next injection. Every non-exempt injection opens a window; when the user
 *    moves on (ignoreWindowTurns user turns) and the assistant never used the
 *    memory's cues, the window is marked ignored. Repeated ignored windows
 *    put the item on a bounded cooldown measured in recall cycles.
 *
 * Non-negotiable boundaries:
 * - never deletes a row, never edits statement content
 * - cooldown/recovery writes go through mergeMemoryMetadata (never touch
 *   updated_at, so bookkeeping cannot boost recency)
 * - ALL standing rules (instruction, preference, pinned) are exempt from
 *   ignore-credit: compliance with a negative rule leaves no lexical echo
 * - implicit usage NEVER promotes a memory's scope or authority: assistant
 *   text echoing assistant-derived content is not user evidence. Credit only
 *   governs whether an existing item is injected again.
 */

import type { Config } from "../config.js"
import { tokenizeQuery } from "../storage/query-terms.js"
import type { Storage } from "../storage/storage.js"
import type { Memory, SearchHit } from "../types.js"
import { expandQuery } from "./expansion.js"
import { episodeRole } from "./extractors.js"

export type RecallConfig = Config["recall"]

export interface RecallCredit {
  injections: number
  implicitUsed: number
  ignoredStreak: number
  coolingRemaining: number
  lastInjectedAt: number
  /** user turns elapsed while awaiting usage (null = no open window) */
  pendingTurns: number | null
  pendingSession: string | null
}

function nonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0
}

export function creditOf(memory: Memory): RecallCredit {
  const raw = memory.metadata.recallCredit as Partial<RecallCredit> | undefined
  return {
    injections: nonNeg(raw?.injections),
    implicitUsed: nonNeg(raw?.implicitUsed),
    ignoredStreak: nonNeg(raw?.ignoredStreak),
    coolingRemaining: nonNeg(raw?.coolingRemaining),
    lastInjectedAt: nonNeg(raw?.lastInjectedAt),
    pendingTurns: typeof raw?.pendingTurns === "number" ? nonNeg(raw.pendingTurns) : null,
    pendingSession: typeof raw?.pendingSession === "string" ? raw.pendingSession : null,
  }
}

/**
 * Rule-like items never enter implicit ignore-credit: a negative constraint
 * ("do not X") is obeyed by the assistant NOT saying X, and compliance
 * prevents failures without leaving echo in text. Penalising non-echo would
 * cool exactly the rules that are working.
 */
export function isCreditExempt(memory: Memory): boolean {
  return memory.pinned || memory.type === "instruction" || memory.type === "preference"
}

export function isCreditCooling(memory: Memory): boolean {
  if (isCreditExempt(memory)) return false
  return creditOf(memory).coolingRemaining > 0
}

export function isRuleChannel(memory: Memory): boolean {
  return memory.type === "instruction"
}

export interface UmpContextMeta {
  target?: string
  appliesWhen?: string
  rationale?: string
  state?: "accepted" | "proposed" | "rejected"
  polarity?: "affirm" | "negate"
  contextCues?: string[]
}

export function umpContextOf(memory: Memory): UmpContextMeta {
  const raw = memory.metadata.umpContext as UmpContextMeta | undefined
  return raw && typeof raw === "object" ? raw : {}
}

/**
 * A prompt needs session context to be interpreted when it contains
 * demonstrative/anaphoric markers ("那个", "刚才", "that", "it") or carries
 * almost no content tokens. Explicit new-topic prompts with concrete nouns
 * and no deictic markers return false - so historical context NEVER sticks
 * onto a fresh question.
 */
export function needsContextualQuery(query: string, config: RecallConfig): boolean {
  if (!config.queryContextualization) return false
  const q = query.trim()
  if (!q) return false
  // Unambiguous CJK demonstratives/time deixis
  if (/那个|这个|刚才|刚刚|上面|上述|前面提到|之前说|按刚才|照刚才/.test(q)) return true
  // Unambiguous English phrases ("that one", "the previous", "earlier", ...)
  if (
    /\b(?:that one|this one|those ones|the previous|earlier|mentioned above|mentioned earlier)\b/i.test(
      q,
    )
  ) {
    return true
  }
  const cov = tokenizeQuery(q).coverageTokens
  if (cov.length === 0) return true
  // Bare it/that/this count as deixis ONLY in short fragments ("change it",
  // "what about it?"), never mid-sentence relative pronouns like
  // "topic that matches ..." - treating those as deixis causes topic stickiness.
  const words = q.split(/\s+/).length
  if (cov.length <= 3 && words <= 5 && /\b(?:it|that|this|above)\b/i.test(q)) return true
  if (/^(?:it|that|this)\b/i.test(q) && words <= 6) return true
  return false
}

/**
 * Build (searchText, evidenceTokens) for hook recall.
 *
 * Explicit queries pass through unchanged: searchText === rawQuery and
 * evidenceTokens === raw content tokens.
 *
 * Deictic queries get up to maxContextTerms entities extracted from recent
 * USER messages in the same session (Latin identifiers and Han word runs,
 * ranked by how many recent turns mention them). Those terms BOTH enrich the
 * candidate search AND join the evidence denominator - a hit must still
 * match real topical entities, not just one generic filler word.
 */
export function buildContextualQuery(
  storage: Storage,
  sessionId: string | undefined,
  rawQuery: string,
  config: RecallConfig,
): { searchText: string; evidenceTokens: string[] } {
  const rawTokens = tokenizeQuery(rawQuery).coverageTokens
  if (!sessionId || !needsContextualQuery(rawQuery, config)) {
    const shortLit = tokenizeQuery(rawQuery).shortTokens.filter((t) => !/^\d+$/.test(t))
    return { searchText: rawQuery, evidenceTokens: [...new Set([...rawTokens, ...shortLit])] }
  }

  const episodes = storage.listEpisodes({ sessionId, kind: "message", limit: 30 })
  const userTexts: string[] = []
  for (const e of episodes) {
    if (episodeRole(e) !== "user") continue
    const text = e.content.replace(/^user:\s*/i, "").trim()
    if (!text || text === rawQuery.trim()) continue
    if (userTexts.includes(text)) continue
    userTexts.push(text)
    if (userTexts.length >= config.contextWindowTurns) break
  }
  if (userTexts.length === 0) return { searchText: rawQuery, evidenceTokens: rawTokens }

  const termTurnCounts = new Map<string, number>()
  const rawSet = new Set(rawTokens.map((t) => t.toLowerCase()))
  for (const text of userTexts) {
    const perTurn = new Set<string>()
    for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) {
      const w = m[0].toLowerCase()
      if (!LATIN_STOPWORDS.has(w) && !rawSet.has(w)) perTurn.add(w)
    }
    for (const m of text.matchAll(/\p{Script=Han}{2,}/gu)) {
      const run = m[0]
      // whole Han chunks (or 4-char slices of long runs) count as ONE unit each
      if (run.length <= 8) {
        if (!rawSet.has(run)) perTurn.add(run)
      } else {
        for (let i = 0; i < run.length && perTurn.size < 12; i += 4) {
          const chunk = run.slice(i, i + 4)
          if (!rawSet.has(chunk)) perTurn.add(chunk)
        }
      }
    }
    for (const t of perTurn) termTurnCounts.set(t, (termTurnCounts.get(t) ?? 0) + 1)
  }

  const chosen = [...termTurnCounts.entries()]
    .sort((a, b) => {
      const aLatin = /^[a-z]/.test(a[0]) ? 1 : 0
      const bLatin = /^[a-z]/.test(b[0]) ? 1 : 0
      return bLatin - aLatin || b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0])
    })
    .slice(0, config.maxContextTerms)
    .map(([t]) => t)
  // evidence denominator = contextual entities + literal Latin identifiers
  // from the raw query. Noisy deictic bigrams ("那个", "什么") are excluded so
  // they never dilute or artificially satisfy the evidence floor.
  const rawLatin = rawTokens.filter(
    (t) => /^[a-z]/i.test(t) && !LATIN_STOPWORDS.has(t.toLowerCase()),
  )
  const evidenceTokens = [...new Set([...rawLatin, ...chosen])]
  if (evidenceTokens.length === 0) return { searchText: rawQuery, evidenceTokens: rawTokens }

  const suffix = chosen.join(" ").slice(0, 200)
  return {
    searchText: `${rawQuery} ${suffix}`.slice(0, 500),
    evidenceTokens,
  }
}

/** Credit state after an explicit useful outcome (for feedback recovery). */
export function creditAfterExplicitUse(memory: Memory): RecallCredit | null {
  if (!memory.metadata.recallCredit) return null
  const c = creditOf(memory)
  return { ...c, ignoredStreak: 0, coolingRemaining: 0, pendingTurns: null }
}

/**
 * Absolute admission evidence for a hit (UMP Core read invariant: admission
 * MUST depend on evidence for THIS query, never merely on relative rank).
 *
 * - ctx neighbours: never self-inject.
 * - vector branch: semantic evidence already earned the hit.
 * - LIKE branch with literal match (expansionOnly false): real query term the
 *   trigram index could not express (e.g. two-character CJK words).
 * - direct (non-expansionOnly) match: must cover >= minCoverage of query
 *   content tokens - two weak one-word matches cannot pass by being close
 *   in score to each other.
 * - expansionOnly match: needs >= minBridge distinct corroborating concept
 *   sources, so cross-language bridge targets pass while a single coincidental
 *   synonym does not.
 */
export function hasAbsoluteEvidence(
  hit: SearchHit,
  query: string,
  config: RecallConfig,
  evidenceTokens?: string[],
): boolean {
  if (hit.layer !== "memory" || !hit.memory || hit.branch === "ctx" || hit.score <= 0) return false
  const uc = umpContextOf(hit.memory)
  if (uc.state === "rejected") return false // rejected proposals never auto-inject
  if (hit.branch === "vec") return true
  if (hit.expansionOnly) {
    const expanded = expandQuery(query)
    if (expanded.pairs.length === 0) return false
    return bridgeSources(hit.memory.content, expanded.pairs) >= config.minBridge
  }
  // Lexical hits (FTS and LIKE alike) must clear the same content-coverage
  // floor: an unconditional LIKE pass let a 1-word incidental match beat a
  // rejected direct hit and caused false injections on out-of-store queries.
  const shortLit = tokenizeQuery(query).shortTokens.filter((t) => !/^\d+$/.test(t))
  const coverageTokens = evidenceTokens ?? [
    ...new Set([...tokenizeQuery(query).coverageTokens, ...shortLit]),
  ]
  if (coverageTokens.length === 0) return true
  const lower = hit.memory.content.toLowerCase()
  const matched = coverageTokens.filter((t) => lower.includes(t.toLowerCase())).length
  return matched / coverageTokens.length >= config.minCoverage
}

function bridgeSources(content: string, pairs: Array<{ source: string; target: string }>): number {
  const lower = content.toLowerCase()
  const bySource = new Map<string, string[]>()
  for (const p of pairs) {
    const list = bySource.get(p.source) ?? []
    list.push(p.target.toLowerCase())
    bySource.set(p.source, list)
  }
  let count = 0
  for (const forms of bySource.values()) {
    if (forms.some((f) => lower.includes(f))) count++
  }
  return count
}

/**
 * Select what actually gets injected from a wider search pool, record the
 * injections and advance existing cooldowns by one recall cycle.
 */
export function applyRecallPolicy(
  storage: Storage,
  candidates: SearchHit[],
  opts: {
    config: RecallConfig
    limit: number
    sessionId?: string
    query?: string
    evidenceTokens?: string[]
  },
): SearchHit[] {
  const { config, limit } = opts

  // Advance cooling counters once per recall cycle (never during optimizer
  // replay: replay calls search(), not this policy). Exempt rule items are
  // cleared outright and never count as cooled.
  const coolingBefore = storage.listRecallCredits({ cooling: true, limit: 200 })
  const cooledIds = new Set<string>()
  if (config.implicitCredit) {
    for (const m of coolingBefore) {
      const c = creditOf(m)
      if (isCreditExempt(m)) {
        if (c.coolingRemaining !== 0 || c.ignoredStreak !== 0 || c.pendingTurns !== null) {
          storage.mergeMemoryMetadata(m.id, {
            recallCredit: { ...c, coolingRemaining: 0, ignoredStreak: 0, pendingTurns: null },
          })
        }
        continue
      }
      cooledIds.add(m.id)
      storage.mergeMemoryMetadata(m.id, {
        recallCredit: { ...c, coolingRemaining: Math.max(0, c.coolingRemaining - 1) },
      })
    }
  }

  const query = opts.query ?? ""
  const rawPool = candidates.filter(
    (h) =>
      !(h.memory && umpContextOf(h.memory).state === "rejected") &&
      !cooledIds.has(h.id) &&
      !(h.memory && isCreditCooling(h.memory)) &&
      (query.length > 0
        ? hasAbsoluteEvidence(h, query, config, opts.evidenceTokens)
        : h.layer === "memory" && h.branch !== "ctx"),
  )

  // logicalId version uniqueness (latest active revision wins) + slotKey
  // competition (one winner per explicit slotKey), then small bounded
  // context-fit tilt among candidates that ALREADY passed evidence gates.
  const byLogical = new Map<string, SearchHit>()
  const deduped: SearchHit[] = []
  for (const h of rawPool) {
    const lid =
      typeof h.memory!.metadata.logicalId === "string"
        ? (h.memory!.metadata.logicalId as string)
        : ""
    if (!lid) {
      deduped.push(h)
      continue
    }
    const prev = byLogical.get(lid)
    const rev = (m: Memory) => (typeof m.metadata.revision === "number" ? m.metadata.revision : 1)
    if (
      !prev ||
      rev(h.memory!) > rev(prev.memory!) ||
      (rev(h.memory!) === rev(prev.memory!) && h.score > prev.score)
    ) {
      byLogical.set(lid, h)
    }
  }
  deduped.push(...byLogical.values())

  // context-fit tilt computed BEFORE slotKey competition so two background
  // variants of the same slot compete with their context fit, not raw rank.
  // Bounded and applied only to candidates that already passed evidence gates.
  const ctxSource = `${query} ${(opts.evidenceTokens ?? []).join(" ")}`.toLowerCase()
  const fitScore = (h: SearchHit): number => {
    const uc = umpContextOf(h.memory!)
    const cues = [
      ...(uc.contextCues ?? []),
      ...(uc.target ? [uc.target] : []),
      ...(uc.appliesWhen ? tokenizeQuery(uc.appliesWhen).coverageTokens.slice(0, 6) : []),
    ]
    if (cues.length === 0 || !ctxSource) return 0
    let matched = 0
    for (const c of cues) {
      if (c && ctxSource.includes(c.toLowerCase())) matched++
    }
    return matched / cues.length
  }
  const withTilt = deduped
    .map((h, i) => ({ h, i, score: h.score * (1 + config.contextFitBoost * fitScore(h)) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)

  const bySlot = new Map<string, (typeof withTilt)[number]>()
  const slotless: SearchHit[] = []
  for (const item of withTilt) {
    const sk =
      typeof item.h.memory!.metadata.slotKey === "string"
        ? (item.h.memory!.metadata.slotKey as string)
        : ""
    if (!sk) {
      slotless.push(item.h)
      continue
    }
    if (!bySlot.has(sk)) bySlot.set(sk, item)
  }
  const pool = [...slotless, ...[...bySlot.values()].map((x) => x.h)]

  const pickBudget = (list: SearchHit[], budget: number): SearchHit[] =>
    budget <= 0 ? [] : list.slice(0, budget)

  let selected: SearchHit[]
  if (config.channelSeparation) {
    const rules = pickBudget(
      pool.filter((h) => isRuleChannel(h.memory!)),
      config.ruleBudget,
    )
    // unused rule budget flows to context so a quiet rule channel never
    // starves a genuinely relevant answer
    const context = pickBudget(
      pool.filter((h) => !isRuleChannel(h.memory!)),
      Math.max(0, limit - rules.length),
    )
    selected = [...rules, ...context].slice(0, limit)
  } else {
    selected = pickBudget(pool, limit)
  }

  recordRecallInjections(
    storage,
    selected.map((h) => h.memory!),
    opts.sessionId,
    config,
  )
  return selected
}

/** Record non-exempt memory injections on ANY injection surface (hook recall OR session-start bundle). */
export function recordRecallInjections(
  storage: Storage,
  memories: Memory[],
  sessionId: string | undefined,
  config: RecallConfig,
): void {
  if (!config.implicitCredit) return
  const now = Date.now()
  for (const m of memories) {
    if (isCreditExempt(m)) continue // standing rules never enter ignore-credit
    const c = creditOf(m)
    storage.mergeMemoryMetadata(m.id, {
      recallCredit: {
        ...c,
        injections: c.injections + 1,
        lastInjectedAt: now,
        // keep accumulating an already-open window so repeated injection
        // cannot postpone evaluation forever
        pendingTurns: c.pendingTurns ?? 0,
        pendingSession: sessionId ?? c.pendingSession,
      } satisfies RecallCredit,
    })
    storage.recordMetric("recall:implicit:injected", 1)
  }
}

/**
 * Evaluate pending injection windows at turn-end. Advances by fresh user
 * messages in the payload (bounded 0..3 per call) - NOT by turn-end hook
 * invocations, because PostToolUse adapters fire turn-end many times per
 * assistant turn, and NOT by inserted episode timestamps, because identical
 * repeated user text deduplicates to an old episode.
 */
export function evaluateImplicitCredit(
  storage: Storage,
  opts: { config: RecallConfig; sessionId?: string; userTurns: number; assistantTexts: string[] },
): void {
  const { config, sessionId } = opts
  if (!config.implicitCredit || !sessionId) return
  const pending = storage.listRecallCredits({ pendingSessionId: sessionId, limit: 100 })
  if (pending.length === 0) return

  const userTurns = Math.min(3, Math.max(0, Math.floor(opts.userTurns)))
  const payloadAssistant = opts.assistantTexts.join("\n").slice(0, 20_000)

  for (const memory of pending) {
    const c = creditOf(memory)
    if (isCreditExempt(memory)) {
      // rule items never get cooled - clear any leftover window state
      storage.mergeMemoryMetadata(memory.id, {
        recallCredit: { ...c, pendingTurns: null, ignoredStreak: 0, coolingRemaining: 0 },
      })
      continue
    }
    if (c.pendingTurns === null) continue

    // Prefer this turn's raw payload assistant text (dedup-proof); fall back
    // to recent stored assistant episodes if the adapter sent none.
    let text = payloadAssistant
    if (!text) {
      text = storage
        .listEpisodes({ sessionId, kind: "message", limit: 24 })
        .filter((e) => {
          const r = episodeRole(e)
          return r === "assistant" || r === "model"
        })
        .map((e) => e.content)
        .join("\n")
        .slice(0, 20_000)
    }

    if (text && looksUsed(memory, text)) {
      storage.mergeMemoryMetadata(memory.id, {
        recallCredit: {
          ...c,
          implicitUsed: c.implicitUsed + 1,
          ignoredStreak: 0,
          coolingRemaining: 0,
          pendingTurns: null,
        } satisfies RecallCredit,
      })
      storage.recordMetric("recall:implicit:used", 1)
      continue
    }

    if (userTurns <= 0) continue
    const nextTurns = c.pendingTurns + userTurns
    if (nextTurns < config.ignoreWindowTurns) {
      storage.mergeMemoryMetadata(memory.id, {
        recallCredit: { ...c, pendingTurns: nextTurns } satisfies RecallCredit,
      })
      continue
    }

    const ignoredStreak = c.ignoredStreak + 1
    const triggerCooldown = ignoredStreak >= config.cooldownInjections
    storage.mergeMemoryMetadata(memory.id, {
      recallCredit: {
        ...c,
        ignoredStreak: triggerCooldown ? 0 : ignoredStreak,
        coolingRemaining: triggerCooldown ? config.cooldownTurns : c.coolingRemaining,
        pendingTurns: null,
      } satisfies RecallCredit,
    })
    storage.recordMetric("recall:implicit:ignored", 1)
    if (triggerCooldown) storage.recordMetric("recall:implicit:cooldown", 1)
  }
}

const LATIN_STOPWORDS = new Set([
  "that",
  "this",
  "with",
  "from",
  "into",
  "will",
  "shall",
  "would",
  "could",
  "should",
  "there",
  "their",
  "about",
  "using",
  "user",
  "approved",
  "proposal",
  "function",
  "const",
  "return",
  "import",
  "export",
  "type",
  "name",
  "value",
  "true",
  "false",
  "null",
])

/**
 * Conservative cue match: would an assistant that actually used this memory
 * naturally reproduce these cues? Strong identifiers (Valkey, electronAPI,
 * CUDA_VISIBLE_DEVICES) or overlapping Han 4-grams / 8-char spans count;
 * generic function words never do.
 */
export function looksUsed(memory: Memory, assistantText: string): boolean {
  const lower = assistantText.toLowerCase()
  const compact = lower.replace(/\s+/g, "")

  const latin = new Set<string>()
  for (const m of memory.content.toLowerCase().matchAll(/[a-z][a-z0-9_]{3,}/g)) {
    const w = m[0]
    if (!LATIN_STOPWORDS.has(w)) latin.add(w)
    if (latin.size >= 32) break
  }
  for (const token of latin) {
    if (lower.includes(token)) return true
  }

  const han4 = new Set<string>()
  for (const m of memory.content.matchAll(/\p{Script=Han}{4,}/gu)) {
    const run = m[0]
    for (let i = 0; i + 4 <= run.length && han4.size < 40; i++) han4.add(run.slice(i, i + 4))
  }
  let hanHits = 0
  for (const gram of han4) {
    if (compact.includes(gram)) hanHits++
    if (hanHits >= 2) return true
  }

  const contentCompact = memory.content.replace(/\s+/g, "")
  let windows = 0
  for (let i = 0; i + 8 <= contentCompact.length && windows < 20; i += 4, windows++) {
    if (compact.includes(contentCompact.slice(i, i + 8))) return true
  }
  return false
}
