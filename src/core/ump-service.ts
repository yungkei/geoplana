/**
 * UMP `0.1` baseline (L2): host-model consolidation tools + deterministic
 * verifier, with additive extensibility built in from first release.
 *
 * Protocol version is "0.1" (major 0, minor 1). Compatibility rule:
 * - `umpVersion` is `major.minor`; major is the compatibility boundary.
 * - Same major (0) with minor >= 1 is wire-compatible (additive optional
 *   fields only). Unknown feature semantics are gated by `requires` so
 *   verifiers NEVER silently drop semantics they do not support.
 *
 * Two-tool flow (primary host extraction path):
 *   1. memory_consolidate -> bounded packet { window, existing, rules, capabilities, batchId }
 *   2. model proposes ADD / UPDATE / SUPERSEDE / NOOP operations
 *   3. memory_apply       -> verifies EVERY op deterministically and applies
 *
 * Core invariants (PROTOCOL.md):
 * - envelope <= 32KB, ops <= server advertised maxOps (default 8, hard cap 64)
 * - idempotency by batchId (receipt persisted as non-extracted note episode,
 *   O(1) hash lookup, cross-process; replay returns identical receipt)
 * - grounding existence + verbatimAnchor substring check in cited episodes
 * - privacy (<private> stripped before archive; tag rejected on input)
 * - actor="user" requires cited user-role episode, else downgraded to derived;
 *   derived/proposed always start in session scope (never auto-global)
 * - state=rejected -> NOOP; UPDATE metadata-only (never changes statement or
 *   logicalId or provenance); SUPERSEDE keeps old rows and chains logicalId/revision
 * - isFragmentary statement floor (no CJK length bias) in all scopes
 * - exact content-hash duplicates -> NOOP (never bump importance)
 * - `requires` feature list: any unsupported requirement fails closed (never
 *   silently ignored); `extensions` (<=8KB) preserved round-trip.
 */

import { v7 as uuidv7 } from "uuid"
import { z } from "zod"
import type { Config } from "../config.js"
import type { Storage } from "../storage/storage.js"
import { ContextFieldsSchema, type Memory, type SaveMemoryInput } from "../types.js"
import { validUntilOf } from "./expiry.js"
import { episodeRole } from "./extractors.js"
import type { MemoryService } from "./memory-service.js"
import { normalizeProjectDir, projectNamespace, recallNamespaces } from "./scope.js"
import { SearchService } from "./search-service.js"
import { cleanStatement, isFragmentary } from "./statement.js"
import { contentHash, stripPrivate } from "./text.js"

/** Protocol baseline version (unreleased before 0.1 -> positioned as 0.1). */
export const CURRENT_UMP_VERSION = "0.1"
export const UMP_MAJOR_VERSION = 0
export const UMP_BASELINE_MINOR = 1

export const UmpKindSchema = z.enum(["rule", "decision", "knowledge", "lesson"])
export const UmpActorSchema = z.enum(["user", "assistant", "system", "derived"])
export type UmpKind = z.infer<typeof UmpKindSchema>

export const UmpContextInputSchema = ContextFieldsSchema.extend({
  evidenceExcerpt: z.string().max(500).optional(),
})

export const UmpProvenanceInputSchema = z.object({
  sourceEpisodeIds: z.array(z.string().min(1)).min(1).max(8),
  actor: UmpActorSchema,
  extraction: z
    .enum(["host-model", "external-model", "deterministic", "manual"])
    .default("host-model"),
  verbatimAnchor: z.string().min(1).max(500),
  model: z.string().max(120).optional(),
})

export const UmpSalienceInputSchema = z.object({
  importance: z.number().min(0).max(1).default(0.6),
  reason: z.string().max(200).optional(),
})

export const UmpValidityInputSchema = z.object({
  validFrom: z.union([z.number(), z.string()]).nullable().optional(),
  validUntil: z.union([z.number(), z.string()]).nullable().optional(),
  condition: z.string().max(300).nullable().optional(),
  supersedes: z.array(z.string().min(1)).max(8).optional(),
})

export const UmpRecordInputSchema = z.object({
  kind: UmpKindSchema,
  strictness: z.enum(["hard", "soft"]).optional(),
  subtype: z.string().min(1).max(32).optional(),
  tags: z.array(z.string().min(1).max(32)).max(16).optional(),
  statement: z.string().min(1).max(2000),
  summary: z.string().max(200).optional(),
  context: UmpContextInputSchema.optional(),
  provenance: UmpProvenanceInputSchema.optional(),
  salience: UmpSalienceInputSchema.optional(),
  validity: UmpValidityInputSchema.optional(),
  slotKey: z.string().min(1).max(80).optional(),
  logicalId: z.string().min(1).max(80).optional(),
  extensions: z.record(z.string(), z.unknown()).optional(),
})

export const UmpOpSchema = z.object({
  op: z.enum(["ADD", "UPDATE", "SUPERSEDE", "NOOP"]),
  targetIds: z.array(z.string().min(1)).min(1).max(8).optional(),
  noopReason: z.string().max(120).optional(),
  record: UmpRecordInputSchema.optional(),
  requires: z.array(z.string().min(1).max(64)).max(8).optional(),
})

/** MCP input hint schema: advertises structure without pre-rejecting sibling ops. */
export const UmpOpMcpSchema = z
  .object({
    op: z.string().describe("operation: ADD, UPDATE, SUPERSEDE, or NOOP"),
    targetIds: z
      .array(z.string())
      .max(8)
      .optional()
      .describe("target record ids for UPDATE (1) or SUPERSEDE (1..8)"),
    noopReason: z.string().max(120).optional().describe("reason when op is NOOP"),
    record: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("record fields: kind, statement, context, provenance, salience, validity, tags"),
    requires: z
      .array(z.string())
      .max(8)
      .optional()
      .describe("feature requirements this op depends on"),
  })
  .passthrough()

export const UmpEnvelopeSchema = z.object({
  umpVersion: z.string().regex(/^\d+\.\d+$/),
  batchId: z.string().min(1).max(80),
  ops: z.array(z.unknown()).max(64), // outer hard cap; service maxOps (default 8) checked separately
  requires: z.array(z.string().min(1).max(64)).max(16).optional(),
})

export type UmpRecordInput = z.infer<typeof UmpRecordInputSchema>
export type UmpOp = z.infer<typeof UmpOpSchema>

export type UmpOpStatus = "applied" | "superseded" | "updated" | "noop" | "rejected"

export interface UmpOpResult {
  index: number
  status: UmpOpStatus
  id?: string
  logicalId?: string
  revision?: number
  reasonCode?: string
  message?: string
}

export interface UmpCapabilities {
  umpVersion: string
  supportedMajor: number
  conformance: "L2"
  extensions: string[]
  limits: {
    maxOps: number
    maxBatchBytes: number
    maxOpsHardCap: number
    maxExtensionBytes: number
    maxWindowChars: number
    maxRemoteEpisodes: number
  }
}

export interface UmpReceipt {
  umpVersion: string
  batchId: string
  applied: number
  superseded: number
  updated: number
  noop: number
  rejected: number
  reasons: string[]
  results?: UmpOpResult[]
  batchInvalid?: boolean
}

export interface UmpConsolidateInput {
  sessionId?: string
  namespaces?: string[]
  windowSize?: number
}

export interface UmpConsolidatePacket {
  umpVersion: string
  batchId: string
  scopeKey: string | null
  capabilities: UmpCapabilities
  window: Array<{
    id: string
    role: string
    text: string
    sessionId: string | null
    createdAt: number
  }>
  existing: Array<{
    id: string
    kind: string
    statement: string
    appliesWhen: string | null
    scopeKey: string
  }>
  rules: string[]
}

const MAX_BATCH_BYTES = 32_768
const MAX_OPS_DEFAULT = 8
const MAX_OPS_HARD_CAP = 64
const MAX_EXTENSION_BYTES = 8_192
const MAX_WINDOW_CHARS = 12_000
const LEDGER_PREFIX = "ump-batch-receipt:"

const SUPPORTED_REQUIREMENTS = new Set([
  "idempotency",
  "non-deletion",
  "anchor-substring",
  "metadata-only-update",
  "tags",
  "extensions",
  "logical-id",
  "per-op-results",
])

const SUPPORTED_EXTENSIONS = [
  "tags",
  "subtype",
  "extensions",
  "requires",
  "logical-id",
  "per-op-results",
  "context.state",
  "context.polarity",
  "validity.validFrom",
  "context.rationale",
]

const BLOCKED_EXT_KEYS = new Set(["__proto__", "constructor", "prototype"])

/** UMP kind -> current geoplana storage type (compatible with existing search/filter). */
function storageTypeFor(kind: UmpKind, strictness?: "hard" | "soft"): SaveMemoryInput["type"] {
  switch (kind) {
    case "rule":
      return strictness === "soft" ? "preference" : "instruction"
    case "decision":
      return "decision"
    case "knowledge":
      return "fact"
    case "lesson":
      return "error"
  }
}

function toUmpKindLabel(type: Memory["type"], metadata: Record<string, unknown>): string {
  const explicit = metadata.umpKind
  if (typeof explicit === "string") return explicit
  if (type === "instruction") return "rule(hard)"
  if (type === "preference") return "rule(soft)"
  if (type === "decision") return "decision"
  if (type === "error") return "lesson"
  if (type === "context") return "context(legacy)"
  return "knowledge"
}

function compactText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "")
}

/**
 * Unbound demonstrative + generic head ("那个方案", "this tool") left in a
 * statement. Modifiers in between ("那个内存小的方案") do not match — those
 * are specific enough to stand alone.
 */
export function hasUnresolvedPronoun(statement: string): boolean {
  if (/(?:那个|这个|那种|这种|上述)(?:方案|计划|做法|工具|决定|选项|东西)/.test(statement))
    return true
  return /\b(?:that|this)\s+(?:plan|option|tool|approach|choice|thing)\b/i.test(statement)
}

const NEGATION_RE =
  /[不无没别非禁免未]|排除|杜绝|停用|禁用|弃用|\bnot\b|\bnever\b|\bno\b|\bavoid\b|prohibit|forbid|don'?t|mustn'?t/i
const EXPLICIT_PROHIBITION_ANCHOR_RE =
  /先别|不要|禁止使用|不能用|不得使用|\bnever\b|\bdo not\b|\bmust not\b/i

function hasNegationCue(text: string): boolean {
  return NEGATION_RE.test(text)
}

function shortMessage(text: string, max = 160): string {
  return text.replace(/\s+/g, " ").slice(0, max)
}

function extensionsSizeOk(ext: Record<string, unknown> | undefined): boolean {
  if (!ext) return true
  const keys = Object.keys(ext)
  if (keys.length > 32) return false
  for (const k of keys) {
    if (!k || k.length > 64 || BLOCKED_EXT_KEYS.has(k)) return false
  }
  try {
    return Buffer.byteLength(JSON.stringify(ext), "utf8") <= MAX_EXTENSION_BYTES
  } catch {
    return false
  }
}

const RULES_TEXT = [
  "Only propose durable, future-useful memories. Default to NOOP for status reports, acknowledgments, chatter, or uncertainty.",
  "Check 5 context questions per candidate: (1) concrete target entity (context.target, resolve every pronoun), (2) action/choice, (3) polarity (preserve negations) and state (accepted vs proposed vs rejected), (4) applicability condition (context.appliesWhen) + causal reason (context.rationale), (5) validity/expiry.",
  "Write ONE self-contained statement per record with resolved referents. Keep negation words inside statement. When window names a specific identifier/tool/product name matching the reference, use that exact name in statement instead of a vague generic label.",
  "kind is one of: rule (with strictness hard|soft), decision, knowledge, lesson. Use optional tags/subtype for finer labels instead of new kinds.",
  "provenance MUST cite real sourceEpisodeIds from window and a verbatimAnchor copied verbatim from those episodes.",
  "Use ADD for new claims, SUPERSEDE (targetIds of old rows) to replace outdated claims (old rows are kept and chained via logicalId/revision), NOOP when duplicate or unsure.",
  "UPDATE is metadata-only (context, validity, slotKey, extensions): never try to change statement text in UPDATE.",
  "Echo batchId and umpVersion='0.1' in memory_apply. Stay within capabilities.limits.maxOps ops per call.",
]

export class UmpService {
  private readonly packetSearch: SearchService
  private readonly limits: UmpCapabilities["limits"]

  constructor(
    private readonly storage: Storage,
    private readonly memories: MemoryService,
    cfg?: Config,
  ) {
    this.packetSearch = new SearchService(storage, {
      touch: false,
      queryLog: false,
      expansion: cfg?.recall.expansion !== false,
    })
    this.limits = {
      maxOps: MAX_OPS_DEFAULT,
      maxBatchBytes: MAX_BATCH_BYTES,
      maxOpsHardCap: MAX_OPS_HARD_CAP,
      maxExtensionBytes: MAX_EXTENSION_BYTES,
      maxWindowChars: MAX_WINDOW_CHARS,
      maxRemoteEpisodes: 8,
    }
  }

  capabilities(): UmpCapabilities {
    return {
      umpVersion: CURRENT_UMP_VERSION,
      supportedMajor: UMP_MAJOR_VERSION,
      conformance: "L2",
      extensions: [...SUPPORTED_EXTENSIONS],
      limits: { ...this.limits },
    }
  }

  /** Build a bounded consolidation packet for the host model. Pure read. */
  consolidate(input: UmpConsolidateInput = {}): UmpConsolidatePacket {
    const winLimit = Math.min(Math.max(Math.floor(input.windowSize ?? 12), 1), 30)
    const raw = this.storage.listEpisodes({
      sessionId: input.sessionId,
      namespaces: input.sessionId ? undefined : input.namespaces,
      kind: "message",
      limit: winLimit * 2,
    })
    type WindowItem = UmpConsolidatePacket["window"][number]
    const nearWindow: WindowItem[] = raw
      .reverse() // chronological
      .map((e) => ({ e, text: (stripPrivate(e.content) ?? "").trim() }))
      .filter((x) => x.e.metadata.dropped !== "private" && x.text.length > 0)
      .map(({ e, text }) => ({
        id: e.id,
        role: episodeRole(e) ?? "unknown",
        text: text.slice(0, 600),
        sessionId: e.sessionId,
        createdAt: e.createdAt,
      }))
      .slice(-winLimit)

    // Remote antecedent recall: anaphoric references ("那个方案") often point
    // to turns far older than the recent window. Retrieve earlier same-session
    // episodes matching recent user entities so the model sees the referent.
    const nearIds = new Set(nearWindow.map((w) => w.id))
    const cueTerms = this.antecedentCueTerms(input.sessionId)
    const remoteWindow: WindowItem[] = []
    if (cueTerms.length > 0) {
      const antecedentScopes = input.sessionId
        ? [`session:${input.sessionId}`]
        : (input.namespaces ?? [])
      const epScores = new Map<string, number>()
      // per-term indexed episode search: a single merged multi-term query
      // lets common filler phrases outrank one specific entity via coverage
      const strongTerms = cueTerms.slice(0, 6)
      strongTerms.forEach((term, termIdx) => {
        const rows = this.storage.searchEpisodes(term, {
          namespaces: antecedentScopes,
          limit: 12,
        })
        const weight = (strongTerms.length - termIdx) * 2
        for (const row of rows) {
          epScores.set(row.id, (epScores.get(row.id) ?? 0) + weight)
        }
      })
      const rankedIds = [...epScores.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([id]) => id)

      for (const id of rankedIds) {
        if (remoteWindow.length >= this.limits.maxRemoteEpisodes) break
        if (nearIds.has(id)) continue
        const ep = this.storage.getEpisode(id)
        if (!ep || ep.kind !== "message" || ep.metadata.dropped === "private") continue
        if (input.sessionId && ep.sessionId !== input.sessionId) continue
        const text = (stripPrivate(ep.content) ?? "").trim().slice(0, 600)
        if (!text) continue
        remoteWindow.push({
          id: ep.id,
          role: episodeRole(ep) ?? "unknown",
          text,
          sessionId: ep.sessionId,
          createdAt: ep.createdAt,
        })
      }
    }

    const remoteIds = new Set(remoteWindow.map((w) => w.id))
    const window = [...nearWindow, ...remoteWindow].sort((a, b) => a.createdAt - b.createdAt)
    // enforce total text budget: trim remote extras first, then oldest
    let totalChars = window.reduce((acc, w) => acc + w.text.length, 0)
    for (let i = 0; i < window.length && totalChars > this.limits.maxWindowChars; ) {
      if (remoteIds.has(window[i]!.id)) {
        const removed = window.splice(i, 1)[0]!
        totalChars -= removed.text.length
        remoteIds.delete(removed.id)
      } else {
        i++
      }
    }
    while (window.length > 1 && totalChars > this.limits.maxWindowChars) {
      const removed = window.shift()!
      totalChars -= removed.text.length
    }

    const projectDir = this.episodeProjectDir(
      input.sessionId,
      window.map((w) => w.id),
    )
    const namespaces =
      input.namespaces && input.namespaces.length > 0
        ? input.namespaces
        : recallNamespaces(projectDir ?? undefined, input.sessionId)
    const scopeKey =
      namespaces.length === 1 ? namespaces[0]! : projectDir ? projectNamespace(projectDir) : null

    const lastUsers = window
      .filter((w) => w.role === "user")
      .slice(-2)
      .map((w) => w.text)
      .join(" ")
      .slice(0, 200)
      .trim()
    const existing: UmpConsolidatePacket["existing"] = []
    const seenIds = new Set<string>()
    if (lastUsers) {
      const hits = this.packetSearch.search({
        query: lastUsers,
        namespaces,
        limit: 16,
        includeEpisodes: false,
      })
      for (const h of hits) {
        if (!h.memory || seenIds.has(h.id)) continue
        seenIds.add(h.id)
        existing.push({
          id: h.id,
          kind: toUmpKindLabel(h.memory.type, h.memory.metadata),
          statement: h.memory.content.slice(0, 300),
          appliesWhen: this.readAppliesWhen(h.memory),
          scopeKey: h.memory.namespace,
        })
        if (existing.length >= 16) break
      }
    }
    if (existing.length === 0) {
      for (const m of this.storage.listMemories({ namespaces, limit: 16 })) {
        existing.push({
          id: m.id,
          kind: toUmpKindLabel(m.type, m.metadata),
          statement: m.content.slice(0, 300),
          appliesWhen: this.readAppliesWhen(m),
          scopeKey: m.namespace,
        })
      }
    }

    return {
      umpVersion: CURRENT_UMP_VERSION,
      batchId: uuidv7(),
      scopeKey,
      capabilities: this.capabilities(),
      window,
      existing,
      rules: RULES_TEXT,
    }
  }

  private antecedentCueTerms(sessionId: string | undefined): string[] {
    if (!sessionId) return []
    // Scan bounded session user messages for named technical identifiers:
    // anaphoric replies ("that option then") contain NO entity name, so the
    // entity lives in earlier turns, not the last 3 user utterances.
    const raw = this.storage.listEpisodes({
      sessionId,
      kind: "message",
      limit: 200,
    })
    const userEps = raw.filter((e) => episodeRole(e) === "user").slice(0, 120)
    const weights = new Map<string, number>()
    const stop = new Set([
      "the",
      "and",
      "that",
      "this",
      "with",
      "from",
      "have",
      "user",
      "assistant",
    ])
    userEps.forEach((e, recIdx) => {
      const recWeight = recIdx < 3 ? 2 : 1
      const clean = (e.content.replace(/^user:\s*/i, "") || "").replace(/\b\d{2,4}\b/g, " ")
      const perTurn = new Set<string>()
      for (const m of clean.matchAll(/[A-Za-z_][A-Za-z0-9_-]{3,}/g)) {
        const low = m[0].toLowerCase()
        if (!stop.has(low)) perTurn.add(low)
      }
      for (const low of perTurn) {
        weights.set(low, (weights.get(low) ?? 0) + recWeight * 6)
      }
    })
    const topLatin = [...weights.entries()]
      .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([k]) => k)

    const hanWeights = new Map<string, number>()
    const cjkStop = new Set([
      "那个",
      "这个",
      "方案",
      "我们",
      "可以",
      "就是",
      "还是",
      "一个",
      "什么",
      "开始",
    ])
    userEps.slice(0, 5).forEach((e) => {
      const clean = e.content.replace(/^user:\s*/i, "")
      for (const m of clean.matchAll(/\p{Script=Han}{3,}/gu)) {
        const gram = m[0].slice(0, 6)
        if (!cjkStop.has(gram)) hanWeights.set(gram, (hanWeights.get(gram) ?? 0) + 1)
      }
    })
    const topHan = [...hanWeights.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k]) => k)
      .filter((t) => !topLatin.includes(t))
      .slice(0, 4)

    return [...topLatin, ...topHan]
  }

  private readAppliesWhen(m: Memory): string | null {
    const uc = m.metadata.umpContext as { appliesWhen?: string } | undefined
    return typeof uc?.appliesWhen === "string" ? uc.appliesWhen : null
  }

  private episodeProjectDir(sessionId: string | undefined, ids: string[]): string | null {
    for (const id of ids) {
      const e = this.storage.getEpisode(id)
      const pd = e?.metadata.projectDir
      if (typeof pd === "string" && pd.trim()) return normalizeProjectDir(pd)
    }
    if (sessionId) {
      const map = this.storage.sessionProjectMap().find((x) => x.sessionId === sessionId)
      if (map) return normalizeProjectDir(map.projectDir)
    }
    return null
  }

  private ledgerHash(batchId: string): string {
    return contentHash(`ump-batch-receipt:${batchId}`)
  }

  /** Apply an op batch with full verification, idempotency and non-deletion. */
  apply(envelope: unknown): UmpReceipt {
    const rawSize = (() => {
      try {
        return Buffer.byteLength(JSON.stringify(envelope ?? null), "utf8")
      } catch {
        return MAX_BATCH_BYTES + 1
      }
    })()

    const parsedEnvelope = UmpEnvelopeSchema.safeParse(envelope)
    const batchId =
      envelope &&
      typeof envelope === "object" &&
      typeof (envelope as Record<string, unknown>).batchId === "string"
        ? String((envelope as Record<string, unknown>).batchId).slice(0, 80) || "unknown"
        : "unknown"

    const invalid = (reason: string): UmpReceipt => {
      this.storage.recordMetric("ump:apply:batchInvalid", 1)
      return {
        umpVersion: CURRENT_UMP_VERSION,
        batchId,
        applied: 0,
        superseded: 0,
        updated: 0,
        noop: 0,
        rejected: 0,
        reasons: [reason],
        results: [],
        batchInvalid: true,
      }
    }

    if (rawSize > this.limits.maxBatchBytes) return invalid("batch-too-large")
    if (!parsedEnvelope.success) return invalid("batch-invalid")

    const env = parsedEnvelope.data
    const mVer = /^(\d+)\.(\d+)$/.exec(env.umpVersion)
    const major = mVer ? Number(mVer[1]) : -1
    const minor = mVer ? Number(mVer[2]) : -1
    if (major !== UMP_MAJOR_VERSION || minor < UMP_BASELINE_MINOR) {
      return invalid("unsupported-version")
    }
    if (env.ops.length > this.limits.maxOps) return invalid("too-many-ops")
    if (env.requires?.some((r) => !SUPPORTED_REQUIREMENTS.has(r))) {
      return invalid("unsupported-requirement")
    }

    const hash = this.ledgerHash(env.batchId)
    const prior = this.storage.findEpisodeByHash(hash)
    if (prior) {
      try {
        const receipt = JSON.parse(prior.content) as UmpReceipt
        this.storage.recordMetric("ump:apply:duplicateBatch", 1)
        return receipt
      } catch {
        // corrupt ledger row ignored; ops themselves are replay-safe below
      }
    }

    const receipt: UmpReceipt = {
      umpVersion: CURRENT_UMP_VERSION,
      batchId: env.batchId,
      applied: 0,
      superseded: 0,
      updated: 0,
      noop: 0,
      rejected: 0,
      reasons: [],
      results: [],
    }
    const addReason = (reason: string) => {
      if (!receipt.reasons.includes(reason)) receipt.reasons.push(reason)
    }
    const pushResult = (r: UmpOpResult) => {
      receipt.results!.push(r)
    }

    for (let i = 0; i < env.ops.length; i++) {
      const rawOp = env.ops[i]
      // op-level `requires` checked BEFORE anything else (fail closed on unknown semantics)
      const opRequires =
        rawOp &&
        typeof rawOp === "object" &&
        Array.isArray((rawOp as Record<string, unknown>).requires)
          ? ((rawOp as Record<string, unknown>).requires as unknown[])
          : []
      const badReq = opRequires.find((r) => typeof r !== "string" || !SUPPORTED_REQUIREMENTS.has(r))
      if (badReq !== undefined) {
        receipt.rejected++
        addReason("unsupported-requirement")
        pushResult({
          index: i,
          status: "rejected",
          reasonCode: "unsupported-requirement",
          message: `unsupported requirement: ${shortMessage(String(badReq), 60)}`,
        })
        continue
      }

      const rawOpName =
        rawOp && typeof rawOp === "object" ? (rawOp as Record<string, unknown>).op : undefined
      if (
        typeof rawOpName === "string" &&
        rawOpName !== "ADD" &&
        rawOpName !== "UPDATE" &&
        rawOpName !== "SUPERSEDE" &&
        rawOpName !== "NOOP"
      ) {
        receipt.rejected++
        addReason("unsupported-op")
        pushResult({
          index: i,
          status: "rejected",
          reasonCode: "unsupported-op",
          message: `unknown operation '${shortMessage(rawOpName, 40)}'`,
        })
        continue
      }

      const opParsed = UmpOpSchema.safeParse(rawOp)
      if (!opParsed.success) {
        receipt.rejected++
        addReason("schema")
        const issue = opParsed.error.issues[0]
        pushResult({
          index: i,
          status: "rejected",
          reasonCode: "schema",
          message: issue
            ? shortMessage(`${issue.path.join(".") || "op"}: ${issue.message}`)
            : "invalid op schema",
        })
        continue
      }
      const op = opParsed.data

      if (op.op === "NOOP") {
        receipt.noop++
        if (op.noopReason) addReason(`noop:${op.noopReason}`)
        pushResult({
          index: i,
          status: "noop",
          reasonCode: "noop",
          ...(op.noopReason ? { message: shortMessage(op.noopReason) } : {}),
        })
        continue
      }

      if (op.op === "UPDATE") {
        const outcome = this.applyUpdate(op)
        if (outcome.kind === "updated") {
          receipt.updated++
          pushResult({
            index: i,
            status: "updated",
            id: outcome.id,
            logicalId: outcome.logicalId,
            revision: outcome.revision,
          })
        } else if (outcome.kind === "noop") {
          receipt.noop++
          addReason(`noop:${outcome.reason}`)
          pushResult({ index: i, status: "noop", reasonCode: outcome.reason })
        } else {
          receipt.rejected++
          addReason(outcome.reason)
          pushResult({ index: i, status: "rejected", reasonCode: outcome.reason })
        }
        continue
      }

      // ADD or SUPERSEDE
      if (!op.record) {
        receipt.rejected++
        addReason("schema")
        pushResult({
          index: i,
          status: "rejected",
          reasonCode: "schema",
          message: "record required",
        })
        continue
      }
      const plan = this.verifyNewRecord(op.record, op.op, op.targetIds ?? [])
      if (plan.kind === "noop") {
        receipt.noop++
        addReason(`noop:${plan.reason}`)
        pushResult({ index: i, status: "noop", reasonCode: plan.reason })
      } else if (plan.kind === "reject") {
        receipt.rejected++
        addReason(plan.reason)
        pushResult({ index: i, status: "rejected", reasonCode: plan.reason })
      } else {
        const saved = this.memories.save(plan.saveInput).memory
        // write stable version identity (metadata-only, no updated_at touch)
        const logicalId = plan.logicalId ?? saved.id
        this.storage.mergeMemoryMetadata(saved.id, {
          logicalId,
          revision: plan.revision,
        })
        if (op.op === "ADD") {
          receipt.applied++
          this.storage.recordMetric("ump:ops:applied", 1)
          pushResult({
            index: i,
            status: "applied",
            id: saved.id,
            logicalId,
            revision: plan.revision,
          })
        } else {
          // explicitly supersede all live targets (many-to-one merge support)
          for (const targetId of plan.targetIds) {
            this.storage.supersede(targetId, saved.id)
          }
          receipt.superseded++
          this.storage.recordMetric("ump:ops:superseded", 1)
          pushResult({
            index: i,
            status: "superseded",
            id: saved.id,
            logicalId,
            revision: plan.revision,
          })
        }
      }
    }

    if (receipt.updated > 0) this.storage.recordMetric("ump:ops:updated", receipt.updated)
    if (receipt.noop > 0) this.storage.recordMetric("ump:ops:noop", receipt.noop)
    if (receipt.rejected > 0) this.storage.recordMetric("ump:ops:rejected", receipt.rejected)

    try {
      this.storage.insertEpisode({
        id: uuidv7(),
        namespace: "global",
        sessionId: null,
        kind: "note",
        content: JSON.stringify(receipt),
        metadata: { umpReceipt: true, batchId: receipt.batchId },
        contentHash: hash,
        createdAt: Date.now(),
        compressed: false,
        digest: null,
      })
    } catch {
      // ops themselves are replay-safe (dedup hash, already-superseded checks)
    }

    return receipt
  }

  private applyUpdate(
    op: UmpOp,
  ):
    | { kind: "updated"; id: string; logicalId?: string; revision?: number }
    | { kind: "noop"; reason: string }
    | { kind: "reject"; reason: string } {
    if (op.targetIds?.length !== 1 || !op.record) {
      return { kind: "reject", reason: "schema" }
    }
    const target = this.storage.getMemory(op.targetIds[0]!)
    if (!target) return { kind: "reject", reason: "missing-target" }
    if (target.supersededBy) return { kind: "noop", reason: "already-superseded" }

    const r = op.record
    // Core invariant: UPDATE never changes statement text, logicalId or provenance
    if (
      r.statement !== undefined &&
      cleanStatement(r.statement) !== cleanStatement(target.content)
    ) {
      return { kind: "reject", reason: "update-statement-forbidden" }
    }
    const existingLogical =
      typeof target.metadata.logicalId === "string" ? target.metadata.logicalId : target.id
    if (r.logicalId !== undefined && r.logicalId !== existingLogical) {
      return { kind: "reject", reason: "update-logicalid-forbidden" }
    }
    if (
      r.provenance &&
      JSON.stringify(r.provenance.sourceEpisodeIds) !==
        JSON.stringify(
          (target.metadata.umpProvenance as { sourceEpisodeIds?: string[] } | undefined)
            ?.sourceEpisodeIds ?? [target.sourceEpisodeId].filter(Boolean),
        )
    ) {
      return { kind: "reject", reason: "update-provenance-forbidden" }
    }

    const patch: Record<string, unknown> = {}
    if (r.context) {
      const prev = (target.metadata.umpContext as Record<string, unknown> | undefined) ?? {}
      patch.umpContext = { ...prev, ...r.context }
    }
    if (r.extensions) {
      const merged = {
        ...((target.metadata.extensions as Record<string, unknown> | undefined) ?? {}),
        ...r.extensions,
      }
      if (!extensionsSizeOk(merged)) return { kind: "reject", reason: "extensions-too-large" }
      patch.extensions = merged
    }
    if (r.slotKey !== undefined) patch.slotKey = r.slotKey
    if (r.validity && "validUntil" in r.validity) {
      patch.validUntil =
        r.validity.validUntil == null ? null : validUntilOf({ validUntil: r.validity.validUntil })
    }
    if (r.validity?.condition !== undefined) {
      const prev =
        (patch.umpContext as Record<string, unknown> | undefined) ??
        (target.metadata.umpContext as Record<string, unknown> | undefined) ??
        {}
      if (r.validity.condition !== null)
        patch.umpContext = { ...prev, appliesWhen: r.validity.condition }
    }
    if (Object.keys(patch).length === 0) return { kind: "noop", reason: "update-no-changes" }
    this.storage.mergeMemoryMetadata(target.id, patch)
    return {
      kind: "updated",
      id: target.id,
      logicalId: existingLogical,
      revision: typeof target.metadata.revision === "number" ? target.metadata.revision : 1,
    }
  }

  private verifyNewRecord(
    r: UmpRecordInput,
    mode: "ADD" | "SUPERSEDE",
    targetIds: string[],
  ):
    | { kind: "noop"; reason: string }
    | { kind: "reject"; reason: string }
    | {
        kind: "ok"
        saveInput: SaveMemoryInput
        targetIds: string[]
        logicalId?: string
        revision: number
      } {
    if (!extensionsSizeOk(r.extensions)) {
      return { kind: "reject", reason: "extensions-too-large" }
    }

    // 1. grounding existence
    const prov = r.provenance
    if (!prov) return { kind: "reject", reason: "grounding" }
    const episodes = prov.sourceEpisodeIds.map((id) => this.storage.getEpisode(id))
    if (episodes.some((e) => !e)) return { kind: "reject", reason: "grounding" }
    const present = episodes.filter((e): e is NonNullable<typeof e> => e !== null)

    // 2. anchor substring verification (whitespace-insensitive, case-folded)
    const anchor = compactText(prov.verbatimAnchor)
    const sourceText = compactText(present.map((e) => e.content).join("\n"))
    if (!anchor || !sourceText.includes(anchor)) {
      return { kind: "reject", reason: "anchor-mismatch" }
    }

    // 3. privacy, self-containedness, polarity consistency & statement quality
    if (r.statement.includes("<private")) return { kind: "reject", reason: "privacy" }
    if (isFragmentary(r.statement)) return { kind: "reject", reason: "fragment" }
    if (hasUnresolvedPronoun(r.statement)) {
      return { kind: "reject", reason: "unresolved-pronoun" }
    }
    if (r.context?.polarity === "negate" && !hasNegationCue(r.statement)) {
      return { kind: "reject", reason: "polarity-mismatch" }
    }
    if (
      r.context?.polarity !== "affirm" &&
      EXPLICIT_PROHIBITION_ANCHOR_RE.test(prov.verbatimAnchor) &&
      !hasNegationCue(r.statement)
    ) {
      return { kind: "reject", reason: "polarity-flip" }
    }

    // 4. state gate: rejected proposals never become active records
    const requestedState = r.context?.state
    if (requestedState === "rejected") return { kind: "noop", reason: "rejected-state" }

    // 5. actor authority (verified from cited episodes, never model claim)
    const hasUserVoice = present.some((e) => episodeRole(e) === "user")
    const requestedUser = prov.actor === "user"
    const effectiveUser = requestedUser && hasUserVoice
    const effectiveActor = requestedUser && !hasUserVoice ? "derived" : prov.actor

    // 6. state default & scope computation (model never picks shared scope directly)
    const state =
      requestedState ??
      (r.kind === "decision" ? (effectiveUser ? "accepted" : "proposed") : undefined)
    const sessionId = present.find((e) => e.sessionId)?.sessionId ?? null
    let projectDir: string | null = null
    for (const e of present) {
      const pd = e.metadata.projectDir
      if (typeof pd === "string" && pd.trim()) {
        projectDir = normalizeProjectDir(pd)
        break
      }
    }

    const canShare = effectiveUser && state !== "proposed"
    let namespace: string
    let scope: "project" | "session"
    if (canShare && projectDir) {
      namespace = projectNamespace(projectDir)
      scope = "project"
    } else {
      if (!sessionId) return { kind: "reject", reason: "scope" }
      namespace = `session:${sessionId}`
      scope = "session"
    }

    // 7. salience reason for non-user high-importance claims
    const importance = r.salience?.importance ?? 0.6
    if (importance >= 0.8 && !effectiveUser && !r.salience?.reason) {
      return { kind: "reject", reason: "salience-reason" }
    }

    // 8. SUPERSEDE targets & logicalId/revision lineage
    let liveTargets: string[] = []
    let targetRows: Memory[] = []
    if (mode === "SUPERSEDE") {
      const ids = [...new Set([...targetIds, ...(r.validity?.supersedes ?? [])])].slice(0, 8)
      if (ids.length === 0) return { kind: "reject", reason: "schema" }
      targetRows = ids
        .map((id) => this.storage.getMemory(id))
        .filter((t): t is Memory => t !== null)
      if (targetRows.length === 0) return { kind: "reject", reason: "missing-target" }
      liveTargets = targetRows.filter((t) => !t.supersededBy).map((t) => t.id)
      if (liveTargets.length === 0) return { kind: "noop", reason: "already-superseded" }
    }

    // 9. exact content-hash duplicate within scope degrades to NOOP
    const statement = cleanStatement(r.statement)
    const dup = this.storage.findMemoryByHash(namespace, contentHash(statement))
    if (dup && !dup.supersededBy) return { kind: "noop", reason: "duplicate" }

    // logicalId & revision chain
    const derivedLogicalId =
      r.logicalId ??
      (mode === "SUPERSEDE" && typeof targetRows[0]?.metadata.logicalId === "string"
        ? (targetRows[0].metadata.logicalId as string)
        : undefined)
    let revision = 1
    if (mode === "SUPERSEDE") {
      revision =
        targetRows.reduce(
          (max, t) =>
            Math.max(max, typeof t.metadata.revision === "number" ? t.metadata.revision : 1),
          0,
        ) + 1
    } else if (derivedLogicalId) {
      // ADD referencing an existing logicalId appends the next revision
      const peers = this.storage
        .listMemories({ namespaces: [namespace], includeSuperseded: true, limit: 500 })
        .filter((m) => m.metadata.logicalId === derivedLogicalId)
      revision =
        peers.reduce(
          (max, t) =>
            Math.max(max, typeof t.metadata.revision === "number" ? t.metadata.revision : 1),
          0,
        ) + 1
    }

    const contextMeta: Record<string, unknown> = { ...(r.context ?? {}) }
    if (state !== undefined) contextMeta.state = state
    if (r.validity?.condition && !r.context?.appliesWhen) {
      contextMeta.appliesWhen = r.validity.condition
    }

    const metadata: Record<string, unknown> = {
      umpVersion: CURRENT_UMP_VERSION,
      umpKind: r.kind,
      ...(r.strictness ? { strictness: r.strictness } : {}),
      ...(r.subtype ? { subtype: r.subtype } : {}),
      umpContext: contextMeta,
      umpProvenance: {
        sourceEpisodeIds: prov.sourceEpisodeIds,
        actor: effectiveActor,
        extraction: prov.extraction,
        verbatimAnchor: prov.verbatimAnchor,
        ...(prov.model ? { model: prov.model } : {}),
      },
      scope,
      scopeKey: namespace,
      ...(projectDir && scope === "project" ? { projectDir } : {}),
      ...(r.slotKey ? { slotKey: r.slotKey } : {}),
      ...(derivedLogicalId ? { logicalId: derivedLogicalId } : {}),
      revision,
      ...(r.extensions ? { extensions: r.extensions } : {}),
      ...(r.validity?.validUntil !== undefined
        ? {
            validUntil:
              r.validity.validUntil == null
                ? null
                : validUntilOf({ validUntil: r.validity.validUntil }),
          }
        : {}),
      ...(r.validity?.validFrom !== undefined && r.validity.validFrom !== null
        ? { validFrom: validUntilOf({ validUntil: r.validity.validFrom }) }
        : {}),
      ...(liveTargets.length > 0 ? { supersedesIds: liveTargets } : {}),
    }

    return {
      kind: "ok",
      saveInput: {
        namespace,
        type: storageTypeFor(r.kind, r.strictness),
        content: statement,
        ...(r.summary ? { summary: r.summary } : {}),
        ...(r.tags ? { tags: r.tags } : {}),
        metadata,
        importance,
        sourceEpisodeId: prov.sourceEpisodeIds[0]!,
        ...(liveTargets.length > 0 ? { supersedes: liveTargets[0]! } : {}),
      },
      targetIds: liveTargets,
      logicalId: derivedLogicalId,
      revision,
    }
  }
}
