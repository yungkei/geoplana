import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { z } from "zod"
import type { Geoplana } from "../core/geoplana.js"
import { umpContextOf } from "../core/recall-policy.js"
import { projectNamespace } from "../core/scope.js"
import { UmpOpMcpSchema } from "../core/ump-service.js"
import {
  CaptureInputSchema,
  ContextInputSchema,
  FeedbackInputSchema,
  ResolveConflictInputSchema,
  SaveMemoryInputSchema,
  SearchInputSchema,
  UpdateMemoryInputSchema,
} from "../types.js"
import { APP_VERSION } from "../version.js"

function json(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] }
}

/**
 * Where a memory lands when the agent does not name a scope.
 *
 * Agents used to invent namespaces ("project:my-repo", "project:/some/path"),
 * and every variant was a namespace of its own - a memory saved under a
 * guessed name was invisible to the next session. The server knows the
 * project it was launched for, so it picks the scope itself: rules about how
 * to work are global, everything else belongs to this project.
 */
function defaultNamespace(type: string): string {
  if (type === "instruction") return "global"
  return projectNamespace(process.cwd())
}

/** annotations shared by every read-only tool (local store, no world side effects) */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

/** annotations for write tools that never delete data */
const WRITE_SAFE = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
} as const

/** annotations for operations that can remove data (delete, keep-old) */
const WRITE_DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const

/** MCP tool surface. Keep tool names stable: adapters and agents depend on them. */
export function createMcpServer(geoplana: Geoplana): McpServer {
  const server = new McpServer({
    name: "geoplana",
    // the real release version (from package.json), not a placeholder:
    // MCP clients surface serverInfo.version in their UIs
    version: APP_VERSION,
  })

  server.registerTool(
    "memory_save",
    {
      description:
        "Store a memory (fact/preference/decision/context/instruction/error). " +
        "Duplicates merge automatically; use `supersedes` to replace an outdated memory. " +
        "If the result contains `conflicts`, present them only when the values " +
        "actually contradict each other, then call memory_resolve with the " +
        "user's choice; topical overlap alone is not a conflict. " +
        "namespace is optional: omit it and the server picks the scope that " +
        "matches the type (global for instructions, this project otherwise).",
      inputSchema: {
        ...SaveMemoryInputSchema.shape,
        namespace: z
          .string()
          .min(1)
          .optional()
          .describe(
            "scope for the memory; omit to auto-pick (global for instructions, this project otherwise)",
          ),
      },
      annotations: { title: "Store a memory", ...WRITE_SAFE, idempotentHint: false },
    },
    async (args) =>
      json(
        geoplana.memories.save({
          ...args,
          namespace: args.namespace ?? defaultNamespace(args.type),
        }),
      ),
  )

  server.registerTool(
    "memory_resolve",
    {
      description:
        "Resolve a conflict reported by memory_save. keep-new supersedes the " +
        "old memory, keep-old deletes the new one, keep-both leaves both active.",
      inputSchema: ResolveConflictInputSchema.shape,
      annotations: { title: "Resolve a memory conflict", ...WRITE_DESTRUCTIVE },
    },
    async (args) => json(geoplana.memories.resolve(args)),
  )

  server.registerTool(
    "memory_get",
    {
      description: "Fetch a single memory by id.",
      inputSchema: { id: z.string().describe("id of the memory to fetch") },
      annotations: { title: "Fetch a memory", ...READ_ONLY },
    },
    async ({ id }) => {
      const memory = geoplana.memories.get(id)
      if (!memory) throw new Error(`memory not found: ${id}`)
      return json(memory)
    },
  )

  server.registerTool(
    "memory_update",
    {
      description: "Update fields of an existing memory.",
      inputSchema: {
        id: z.string().describe("id of the memory to update"),
        patch: UpdateMemoryInputSchema,
      },
      annotations: { title: "Update a memory", ...WRITE_SAFE, idempotentHint: true },
    },
    async ({ id, patch }) => {
      const memory = geoplana.memories.update(id, patch)
      if (!memory) throw new Error(`memory not found: ${id}`)
      return json(memory)
    },
  )

  server.registerTool(
    "memory_delete",
    {
      description: "Delete a memory by id.",
      inputSchema: { id: z.string().describe("id of the memory to delete") },
      annotations: { title: "Delete a memory", ...WRITE_DESTRUCTIVE },
    },
    async ({ id }) => json({ deleted: geoplana.memories.delete(id) }),
  )

  server.registerTool(
    "memory_list",
    {
      description: "List memories, optionally filtered by namespace/type.",
      inputSchema: {
        namespaces: z
          .array(z.string())
          .max(32)
          .optional()
          .describe("only these namespaces; omit for all"),
        types: z
          .array(z.enum(["fact", "preference", "decision", "context", "instruction", "error"]))
          .max(6)
          .optional()
          .describe("only these memory types; omit for all"),
        includeSuperseded: z
          .boolean()
          .default(false)
          .describe("also include replaced (superseded) memories"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(50)
          .describe("max memories returned (default 50)"),
        offset: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe("pagination offset for large result sets"),
      },
      annotations: { title: "List memories", ...READ_ONLY },
    },
    async (args) => json(geoplana.memories.list(args)),
  )

  server.registerTool(
    "memory_search",
    {
      description:
        "Hybrid search over curated memories and the lossless episode archive. " +
        "Returns ranked hits with snippets.",
      inputSchema: SearchInputSchema.shape,
      annotations: { title: "Search memories", ...READ_ONLY },
    },
    async (args) => {
      // hybrid read path: prefetch the vector in the async handler; a
      // missing/failed vector degrades to lexical-only inside search
      const queryVector = await geoplana.embedQuery(args.query)
      const hits = geoplana.search.search(args, { queryVector })
      // expose applicability context alongside raw hits so the calling model
      // can judge fit before applying a memory (additive top-level fields)
      return json(
        hits.map((h) => {
          if (!h.memory) return h
          const uc = umpContextOf(h.memory)
          return {
            ...h,
            appliesWhen: uc.appliesWhen ?? null,
            contextState: uc.state ?? null,
          }
        }),
      )
    },
  )

  server.registerTool(
    "memory_feedback",
    {
      description:
        "Mark a memory as useful or useless after using it. Useful feedback " +
        "also credits the search that surfaced the memory. The counters are " +
        "the evidence the memory_stats quality report is computed from.",
      inputSchema: FeedbackInputSchema.shape,
      annotations: { title: "Rate a memory's usefulness", ...WRITE_SAFE, idempotentHint: true },
    },
    async (args) => json(geoplana.memories.feedback(args)),
  )

  server.registerTool(
    "memory_capture",
    {
      description:
        "Capture a raw session event (message/tool_event/compaction_snapshot/note). " +
        "Stored losslessly; structured extraction runs automatically.",
      inputSchema: CaptureInputSchema.shape,
      annotations: { title: "Capture a session event", ...WRITE_SAFE, idempotentHint: false },
    },
    async (args) => json(geoplana.capture.capture(args)),
  )

  server.registerTool(
    "memory_context",
    {
      description:
        "Assemble the context bundle for session start: pinned memories, " +
        "last session state, and recent important decisions/errors.",
      inputSchema: ContextInputSchema.shape,
      annotations: { title: "Build session-start context", ...READ_ONLY },
    },
    async (args) => json(geoplana.context.build(args)),
  )

  server.registerTool(
    "memory_stats",
    {
      description:
        "Storage usage, retention status, and the recall quality report " +
        "(zero-hit rate, LIKE-branch contribution, extraction and feedback " +
        "counters, noise audit). With perf=true, also returns latency " +
        "percentiles (p50/p95/p99) per hook/search/capture event.",
      inputSchema: {
        perf: z.boolean().default(false).describe("also return latency percentiles per event"),
        days: z
          .number()
          .int()
          .min(1)
          .max(365)
          .default(30)
          .describe("evidence window in days (default 30)"),
      },
      annotations: { title: "Storage and recall quality stats", ...READ_ONLY },
    },
    async ({ perf, days }) => {
      const stats = {
        ...geoplana.retention.stats(),
        // evidence-based recall quality: zero hits, branch contribution,
        // extraction outcomes, noise audit - computed from the query log
        quality: geoplana.retention.qualityReport(days),
        // self-tuning observability: evidence-gate progress, active
        // non-default params, last optimizer report (docs/SELF-TUNING.md §7.6)
        optimizer: geoplana.optimizer.status(days),
        // which build this server process actually runs, and which build the
        // host launched it for - a mismatch means the host is still serving
        // an older install (re-run `geoplana setup opencode` to refresh it)
        build: {
          version: APP_VERSION,
          stamp: process.env.GEOPLANA_BUILD ?? null,
        },
      }
      if (!perf) return json(stats)
      const { aggregateMetrics } = await import("../core/metrics.js")
      const since = Date.now() - days * 86_400_000
      const rows = geoplana.storage.metricsSince(since)
      return json({
        ...stats,
        perf: {
          windowDays: days,
          // metric rows are pruned with the hot window, so the sample history
          // can be shorter than the requested window
          oldestSampleAt: rows.length > 0 ? rows[rows.length - 1]!.createdAt : null,
          events: aggregateMetrics(rows),
        },
      })
    },
  )

  server.registerTool(
    "memory_consolidate",
    {
      description:
        "Build a bounded UMP consolidation packet (recent episode window, related existing memories, extraction rules and a batchId). " +
        "Use it at task milestones to propose ADD/UPDATE/SUPERSEDE/NOOP operations, then submit them with memory_apply.",
      inputSchema: {
        sessionId: z
          .string()
          .optional()
          .describe("session id to consolidate; omit with namespaces to read across namespaces"),
        namespaces: z
          .array(z.string())
          .max(8)
          .optional()
          .describe("optional namespaces for source episodes when sessionId is omitted"),
        windowSize: z
          .number()
          .int()
          .min(1)
          .max(30)
          .default(12)
          .describe("max recent message episodes in the window (default 12, max 30)"),
      },
      annotations: { title: "Build UMP consolidation packet", ...READ_ONLY },
    },
    async (args) => json(geoplana.ump.consolidate(args)),
  )

  server.registerTool(
    "memory_apply",
    {
      description:
        "Apply a UMP op batch (ADD, UPDATE, SUPERSEDE, NOOP) through the deterministic verifier. " +
        "Never deletes data: SUPERSEDE keeps old rows, UPDATE changes metadata only. " +
        "Idempotent by batchId: replaying the same batchId returns the original receipt.",
      inputSchema: {
        umpVersion: z
          .string()
          .regex(/^\d+\.\d+$/)
          .describe("UMP protocol version as major.minor (current baseline 0.1, major 0)"),
        batchId: z
          .string()
          .min(1)
          .max(80)
          .describe("unique idempotency batch id (echo the one from memory_consolidate)"),
        ops: z
          .array(UmpOpMcpSchema)
          .max(64)
          .describe(
            "operation objects (ADD, UPDATE, SUPERSEDE, NOOP); stay within packet capabilities limits",
          ),
        requires: z
          .array(z.string())
          .max(16)
          .optional()
          .describe("optional feature requirements that must be supported for this whole batch"),
      },
      annotations: { title: "Apply verified UMP operations", ...WRITE_SAFE, idempotentHint: true },
    },
    async (args) =>
      json(
        geoplana.ump.apply({
          umpVersion: args.umpVersion,
          batchId: args.batchId,
          ops: args.ops,
          ...(args.requires ? { requires: args.requires } : {}),
        }),
      ),
  )

  return server
}

export async function runMcpStdio(geoplana: Geoplana): Promise<void> {
  const server = createMcpServer(geoplana)
  await server.connect(new StdioServerTransport())
}
