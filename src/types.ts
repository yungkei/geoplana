import { z } from "zod"

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const MEMORY_TYPES = [
  "fact",
  "preference",
  "decision",
  "context",
  "instruction",
  "error",
] as const
export const MemoryTypeSchema = z.enum(MEMORY_TYPES)
export type MemoryType = z.infer<typeof MemoryTypeSchema>

export const EPISODE_KINDS = [
  "message",
  "tool_event",
  "compaction_snapshot",
  "note",
  "query",
] as const
export const EpisodeKindSchema = z.enum(EPISODE_KINDS)
export type EpisodeKind = z.infer<typeof EpisodeKindSchema>

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export interface Memory {
  id: string
  namespace: string
  type: MemoryType
  content: string
  summary: string | null
  tags: string[]
  metadata: Record<string, unknown>
  importance: number
  pinned: boolean
  supersededBy: string | null
  sourceEpisodeId: string | null
  contentHash: string
  accessCount: number
  createdAt: number
  updatedAt: number
  lastAccessedAt: number | null
}

export interface Episode {
  id: string
  namespace: string
  sessionId: string | null
  kind: EpisodeKind
  content: string
  metadata: Record<string, unknown>
  contentHash: string
  createdAt: number
  /** warm-tier: content stored gzipped, FTS row removed */
  compressed: boolean
  /** short excerpt kept for browsing compressed episodes */
  digest: string | null
}

// ---------------------------------------------------------------------------
// Inputs (zod-validated at every interface boundary: MCP / HTTP / CLI)
//
// Array inputs carry a .max() cap: unbounded arrays let one oversized
// client submission exhaust memory during validation (one issue object
// per failing element - GHSA-mrhx-c7xc-m3w5; root-fixed by the zod 4
// migration in 1.3.0, the caps stay as defense-in-depth - bounded
// inputs are the project's philosophy, see docs/SECURITY.md). The
// caps are generous protocol bounds, not feature limits: 32
// tags/namespaces, 6 = the full memory-type enum.
// ---------------------------------------------------------------------------

export const ContextFieldsSchema = z.object({
  target: z.string().min(1).max(64).optional().describe("entity or component this memory is about"),
  appliesWhen: z.string().max(300).optional().describe("condition under which this memory applies"),
  rationale: z.string().max(300).optional().describe("why this claim holds (causal reason)"),
  state: z
    .enum(["accepted", "proposed", "rejected"])
    .optional()
    .describe("claim state: accepted, proposed, or rejected"),
  polarity: z
    .enum(["affirm", "negate"])
    .optional()
    .describe("polarity of a standing rule: affirm or negate"),
  contextCues: z
    .array(z.string().min(1).max(64))
    .max(16)
    .optional()
    .describe("retrieval cues from the context"),
})
export type ContextFieldsInput = z.infer<typeof ContextFieldsSchema>

export const SaveMemoryInputSchema = z.object({
  namespace: z
    .string()
    .min(1)
    .describe("scope for the memory (global, project:/repo, session:<id>)"),
  type: MemoryTypeSchema.describe(
    "memory type: fact | preference | decision | context | instruction | error",
  ),
  content: z.string().min(1).describe("full memory text"),
  summary: z.string().optional().describe("optional short summary shown in lists"),
  tags: z.array(z.string()).max(32).default([]).describe("free-form tags for filtering (max 32)"),
  metadata: z.record(z.string(), z.unknown()).default({}).describe("arbitrary JSON metadata"),
  context: ContextFieldsSchema.optional().describe(
    "optional context fields: target, appliesWhen, rationale, state, polarity, contextCues",
  ),
  importance: z
    .number()
    .min(0)
    .max(1)
    .default(0.5)
    .describe("importance 0..1 used in ranking (default 0.5)"),
  pinned: z
    .boolean()
    .default(false)
    .describe("pinned memories are never evicted and lead the session-start bundle"),
  supersedes: z.string().optional().describe("id of an existing memory this one replaces"),
  sourceEpisodeId: z
    .string()
    .optional()
    .describe("id of the episode this memory was extracted from"),
})
export type SaveMemoryInput = z.input<typeof SaveMemoryInputSchema>

export const UpdateMemoryInputSchema = z
  .object({
    content: z.string().min(1).optional().describe("new memory text"),
    summary: z.string().nullable().optional().describe("new summary, or null to clear it"),
    type: MemoryTypeSchema.optional().describe("new memory type"),
    tags: z.array(z.string()).max(32).optional().describe("replace tags (max 32)"),
    metadata: z.record(z.string(), z.unknown()).optional().describe("replace metadata object"),
    /** session the correction happened in - attributes the flow's correction node */
    sessionId: z
      .string()
      .optional()
      .describe("session the correction happened in (flow attribution)"),
    importance: z.number().min(0).max(1).optional().describe("new importance 0..1"),
    pinned: z.boolean().optional().describe("pin/unpin the memory"),
  })
  .describe("fields to update on the memory")
export type UpdateMemoryInput = z.input<typeof UpdateMemoryInputSchema>

export const SearchInputSchema = z.object({
  query: z.string().min(1).describe("search text (any language)"),
  namespaces: z
    .array(z.string())
    .max(32)
    .optional()
    .describe("filter to these namespaces; omitted = all"),
  types: z.array(MemoryTypeSchema).max(6).optional().describe("only these memory types"),
  tags: z.array(z.string()).max(32).optional().describe("require all these tags"),
  /** soft-relevant memory types: boosted in ranking, never filtered out */
  boostTypes: z
    .array(MemoryTypeSchema)
    .max(6)
    .optional()
    .describe("types to soft-boost in ranking, never filtered"),
  limit: z.number().int().min(1).max(100).default(10).describe("max hits returned (default 10)"),
  includeEpisodes: z.boolean().default(true).describe("also search the raw episode archive"),
  includeSuperseded: z.boolean().default(false).describe("include replaced memories"),
  /**
   * session the search runs in; recorded on the query-log episode so the
   * outcome attribution can tell a repeat of the same query apart from a
   * different session asking it
   */
  sessionId: z
    .string()
    .optional()
    .describe("session this search belongs to (for outcome attribution)"),
})
export type SearchInput = z.input<typeof SearchInputSchema>

export const FeedbackInputSchema = z.object({
  id: z.string().min(1).describe("the memory that was used"),
  useful: z
    .boolean()
    .describe(
      "true: the memory helped; false: it was noise. Useful feedback also credits the search that surfaced the memory.",
    ),
})
export type FeedbackInput = z.input<typeof FeedbackInputSchema>

export const CaptureInputSchema = z.object({
  namespace: z.string().min(1).describe("scope for the captured event"),
  sessionId: z.string().optional().describe("session the event belongs to"),
  kind: EpisodeKindSchema.describe(
    "event kind: message | tool_event | compaction_snapshot | note | query",
  ),
  content: z.string().min(1).describe("raw event text (stored losslessly)"),
  metadata: z
    .record(z.string(), z.unknown())
    .default({})
    .describe("arbitrary JSON metadata for the event"),
  extract: z.boolean().default(true).describe("run structured extraction into memories"),
})
export type CaptureInput = z.input<typeof CaptureInputSchema>

export const ContextInputSchema = z.object({
  sessionId: z.string().max(200).optional().describe("session id for credit attribution"),
  namespaces: z
    .array(z.string())
    .min(1)
    .max(32)
    .describe("scopes to include (e.g. ['global', 'project:/repo'])"),
  maxItems: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(20)
    .describe("max memories in the bundle (default 20)"),
  includePinned: z.boolean().default(true).describe("include pinned memories first"),
  includeRecent: z.boolean().default(true).describe("include recent important decisions/errors"),
  recentBudget: z
    .number()
    .int()
    .min(0)
    .max(50)
    .optional()
    .describe("max non-pinned recent items in the bundle (default: up to maxItems)"),
})
export type ContextInput = z.input<typeof ContextInputSchema>

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

export interface SearchHit {
  layer: "memory" | "episode"
  id: string
  /** higher is better */
  score: number
  snippet: string
  memory?: Memory
  episode?: Episode
  /**
   * which storage branch produced this candidate: "fts" = the trigram
   * index, "like" = the supplementary LIKE branch (the only branch that
   * can match a two-character word), "ctx" = the context ring (a
   * capture-order neighbour of a strong hit, surfaced at a discounted
   * score rather than matched). The share of "like" hits tells
   * whether the fallback earns its keep; the share of "ctx" hits shows
   * how often recall leans on conversational adjacency.
   */
  branch?: "fts" | "like" | "ctx" | "vec"
  /**
   * the kind of namespace the hit lives in (never the raw path). The
   * share of session-scoped hits at top ranks is the evidence for/against
   * a scope weight in the ranking.
   */
  nsKind?: "global" | "project" | "session" | "other"
  /**
   * true when the hit matches only expansion-added terms: without query
   * expansion this query would have found nothing. The share of these
   * hits measures what the concept table rescues.
   */
  expansionOnly?: boolean
  /** ids of co-surfacing memories that look conflicting (read-time annotation) */
  possibleConflictWith?: string[]
}

export interface ContextBundle {
  text: string
  items: Array<{
    id: string
    type: MemoryType
    summary: string
    possibleConflictWith?: string[]
  }>
}

export interface CaptureResult {
  episode: Episode
  deduplicated: boolean
  extracted: Memory[]
  /** unresolved same-slot conflicts, grouped by the newly saved memory */
  conflicts: CaptureConflict[]
}

// ---------------------------------------------------------------------------
// Conflict detection & resolution
// ---------------------------------------------------------------------------

export interface CaptureConflict {
  memoryId: string
  candidates: ConflictCandidate[]
}

export interface ConflictCandidate {
  id: string
  type: MemoryType
  summary: string
  content: string
  importance: number
  createdAt: number
}

export const ResolveConflictInputSchema = z.object({
  newId: z.string().describe("the newly saved memory"),
  oldId: z.string().describe("the conflicting existing memory"),
  /** session the resolution happened in - attributes the flow's correction node */
  sessionId: z
    .string()
    .optional()
    .describe("session the resolution happened in (flow attribution)"),
  action: z
    .enum(["keep-new", "keep-old", "keep-both"])
    .describe(
      "keep-new: supersede the old one; keep-old: delete the new one; keep-both: leave both active",
    ),
})
export type ResolveConflictInput = z.input<typeof ResolveConflictInputSchema>
