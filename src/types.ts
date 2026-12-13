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

export const SaveMemoryInputSchema = z.object({
  namespace: z.string().min(1),
  type: MemoryTypeSchema,
  content: z.string().min(1),
  summary: z.string().optional(),
  tags: z.array(z.string()).max(32).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  importance: z.number().min(0).max(1).default(0.5),
  pinned: z.boolean().default(false),
  supersedes: z.string().optional().describe("id of an existing memory this one replaces"),
  sourceEpisodeId: z.string().optional(),
})
export type SaveMemoryInput = z.input<typeof SaveMemoryInputSchema>

export const UpdateMemoryInputSchema = z.object({
  content: z.string().min(1).optional(),
  summary: z.string().nullable().optional(),
  type: MemoryTypeSchema.optional(),
  tags: z.array(z.string()).max(32).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  /** session the correction happened in - attributes the flow's correction node */
  sessionId: z.string().optional(),
  importance: z.number().min(0).max(1).optional(),
  pinned: z.boolean().optional(),
})
export type UpdateMemoryInput = z.input<typeof UpdateMemoryInputSchema>

export const SearchInputSchema = z.object({
  query: z.string().min(1),
  namespaces: z
    .array(z.string())
    .max(32)
    .optional()
    .describe("filter to these namespaces; omitted = all"),
  types: z.array(MemoryTypeSchema).max(6).optional(),
  tags: z.array(z.string()).max(32).optional(),
  /** soft-relevant memory types: boosted in ranking, never filtered out */
  boostTypes: z.array(MemoryTypeSchema).max(6).optional(),
  limit: z.number().int().min(1).max(100).default(10),
  includeEpisodes: z.boolean().default(true),
  includeSuperseded: z.boolean().default(false),
  /**
   * session the search runs in; recorded on the query-log episode so the
   * outcome attribution can tell a repeat of the same query apart from a
   * different session asking it
   */
  sessionId: z.string().optional(),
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
  namespace: z.string().min(1),
  sessionId: z.string().optional(),
  kind: EpisodeKindSchema,
  content: z.string().min(1),
  metadata: z.record(z.string(), z.unknown()).default({}),
  extract: z.boolean().default(true).describe("run structured extraction into memories"),
})
export type CaptureInput = z.input<typeof CaptureInputSchema>

export const ContextInputSchema = z.object({
  namespaces: z.array(z.string()).min(1).max(32).describe("e.g. ['global', 'project:/repo']"),
  maxItems: z.number().int().min(1).max(100).default(20),
  includePinned: z.boolean().default(true),
  includeRecent: z.boolean().default(true),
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
}

// ---------------------------------------------------------------------------
// Conflict detection & resolution
// ---------------------------------------------------------------------------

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
  sessionId: z.string().optional(),
  action: z
    .enum(["keep-new", "keep-old", "keep-both"])
    .describe(
      "keep-new: supersede the old one; keep-old: delete the new one; keep-both: leave both active",
    ),
})
export type ResolveConflictInput = z.input<typeof ResolveConflictInputSchema>
