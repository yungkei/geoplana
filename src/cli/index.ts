#!/usr/bin/env node
import { writeFileSync } from "node:fs"
import { resolve as resolvePath } from "node:path"
import { type ArgsDef, type CommandDef, defineCommand, renderUsage, runMain } from "citty"
import { buildFingerprint } from "../build-info.js"
import { loadConfig } from "../config.js"
import { Geoplana } from "../core/geoplana.js"
import { createStorage } from "../storage/index.js"
import { MIGRATIONS } from "../storage/migrations.js"
import { APP_VERSION } from "../version.js"
import { renderFlowHtml, renderFlowText, renderSessionsText } from "./flow.js"
import { renderTimeline, timelineJson } from "./timeline.js"
import { renderTimelineHtml } from "./timeline-html.js"

function open() {
  const config = loadConfig()
  return new Geoplana(createStorage(config.dbPath!), config)
}

async function withGeoplana<T>(fn: (p: Geoplana) => T | Promise<T>): Promise<T> {
  const p = open()
  try {
    return await fn(p)
  } finally {
    p.close()
  }
}

function print(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
}

const TYPE_DESC = "fact|preference|decision|context|instruction|error"

const save = defineCommand({
  meta: { name: "save", description: "Store a memory" },
  args: {
    namespace: { type: "string", required: true },
    type: { type: "string", required: true, description: TYPE_DESC },
    content: { type: "string", required: true },
    summary: { type: "string" },
    tags: { type: "string", description: "comma-separated" },
    importance: { type: "string" },
    pinned: { type: "boolean", default: false },
    supersedes: { type: "string" },
  },
  run: async ({ args }) =>
    withGeoplana(async (p) => {
      const result = p.memories.save({
        namespace: args.namespace,
        type: args.type as never,
        content: args.content,
        summary: args.summary,
        tags: args.tags ? args.tags.split(",").map((t) => t.trim()) : [],
        importance: args.importance ? Number(args.importance) : 0.5,
        pinned: args.pinned,
        supersedes: args.supersedes,
      })
      // one-shot process: let the in-flight vector writes land before exit
      await p.memories.flushEmbeddings()
      print(result)
    }),
})

const get = defineCommand({
  meta: { name: "get", description: "Fetch a memory by id" },
  args: { id: { type: "positional", required: true } },
  run: async ({ args }) => withGeoplana((p) => print(p.memories.get(args.id))),
})

const update = defineCommand({
  meta: { name: "update", description: "Update a memory" },
  args: {
    id: { type: "positional", required: true },
    content: { type: "string" },
    summary: { type: "string" },
    type: { type: "string", description: TYPE_DESC },
    tags: { type: "string" },
    importance: { type: "string" },
    pinned: { type: "boolean" },
  },
  run: async ({ args }) =>
    withGeoplana(async (p) => {
      const result = p.memories.update(args.id, {
        content: args.content,
        summary: args.summary,
        type: args.type as never,
        tags: args.tags?.split(",").map((t) => t.trim()),
        importance: args.importance ? Number(args.importance) : undefined,
        pinned: args.pinned,
      })
      await p.memories.flushEmbeddings()
      print(result)
    }),
})

const del = defineCommand({
  meta: { name: "delete", description: "Delete a memory" },
  args: {
    id: { type: "positional", required: true },
    dryRun: {
      type: "boolean",
      default: false,
      alias: ["dry-run"],
      description: "preview only, do not write",
    },
  },
  run: async ({ args }) =>
    withGeoplana((p) => {
      if (args.dryRun) {
        // preview: report what would go, without touching the store
        const memory = p.memories.get(args.id)
        return print({
          dryRun: true,
          id: args.id,
          wouldDelete: Boolean(memory),
          memory: memory ?? null,
        })
      }
      return print({ deleted: p.memories.delete(args.id) })
    }),
})

const list = defineCommand({
  meta: { name: "list", description: "List memories" },
  args: {
    namespace: { type: "string", description: "comma-separated namespaces" },
    type: { type: "string", description: TYPE_DESC },
    includeSuperseded: {
      type: "boolean",
      default: false,
      alias: ["include-superseded"],
    },
    limit: { type: "string" },
    offset: { type: "string" },
  },
  run: async ({ args }) =>
    withGeoplana((p) =>
      print(
        p.memories.list({
          namespaces: args.namespace ? args.namespace.split(",").map((s) => s.trim()) : undefined,
          types: args.type ? [args.type as never] : undefined,
          includeSuperseded: args.includeSuperseded,
          limit: args.limit ? Number(args.limit) : undefined,
          offset: args.offset ? Number(args.offset) : undefined,
        }),
      ),
    ),
})

const resolve = defineCommand({
  meta: {
    name: "resolve",
    description: "Resolve a memory conflict: keep-new | keep-old | keep-both",
  },
  args: {
    newId: { type: "string", required: true, alias: ["new-id"] },
    oldId: { type: "string", required: true, alias: ["old-id"] },
    action: { type: "string", required: true, description: "keep-new | keep-old | keep-both" },
  },
  run: async ({ args }) =>
    withGeoplana((p) =>
      print(
        p.memories.resolve({
          newId: args.newId,
          oldId: args.oldId,
          action: args.action as never,
        }),
      ),
    ),
})

const search = defineCommand({
  meta: { name: "search", description: "Search memories and episode archive" },
  args: {
    query: { type: "positional", required: true },
    namespace: { type: "string", description: "comma-separated namespaces" },
    limit: { type: "string" },
    // negatable boolean: --no-episodes excludes the archive layer
    episodes: { type: "boolean", default: true },
  },
  run: async ({ args }) =>
    withGeoplana(async (p) => {
      // hybrid read path: prefetch in the async shell, degrade silently
      const queryVector = await p.embedQuery(args.query)
      print(
        p.search.search(
          {
            query: args.query,
            namespaces: args.namespace ? args.namespace.split(",").map((s) => s.trim()) : undefined,
            limit: args.limit ? Number(args.limit) : 10,
            includeEpisodes: args.episodes,
          },
          { queryVector },
        ),
      )
    }),
})

const capture = defineCommand({
  meta: { name: "capture", description: "Capture a raw event into the archive" },
  args: {
    namespace: { type: "string", required: true },
    kind: {
      type: "string",
      required: true,
      description: "message|tool_event|compaction_snapshot|note",
    },
    content: { type: "string", required: true },
    sessionId: { type: "string", alias: ["session-id"] },
    // negatable boolean: --no-extract stores raw without extraction
    extract: { type: "boolean", default: true },
  },
  run: async ({ args }) =>
    withGeoplana((p) =>
      print(
        p.capture.capture({
          namespace: args.namespace,
          kind: args.kind as never,
          content: args.content,
          sessionId: args.sessionId,
          extract: args.extract,
          metadata: {},
        }),
      ),
    ),
})

const context = defineCommand({
  meta: { name: "context", description: "Build the session-start context bundle" },
  args: {
    namespace: { type: "string", required: true, description: "comma-separated namespaces" },
    maxItems: { type: "string", alias: ["max-items"] },
  },
  run: async ({ args }) =>
    withGeoplana((p) =>
      print(
        p.context.build({
          namespaces: args.namespace.split(",").map((s) => s.trim()),
          maxItems: args.maxItems ? Number(args.maxItems) : 20,
        }),
      ),
    ),
})

/** shared by `geoplana mcp` and the bare-binary agent fallback below */
async function serveMcp(): Promise<void> {
  const p = open()
  const { runMcpStdio } = await import("../mcp/server.js")
  await runMcpStdio(p)
  // housekeeping after the server is up; must never crash the stdio loop
  if (loadConfig().retention.autoGc) {
    try {
      p.retention.gc()
    } catch {
      // GC failure is non-fatal
    }
  }
}

const mcp = defineCommand({
  meta: { name: "mcp", description: "Run the MCP server over stdio" },
  run: async () => serveMcp(),
})

const stats = defineCommand({
  meta: {
    name: "stats",
    description:
      "Show storage usage and retention status; --perf adds latency percentiles and outcome counters",
  },
  args: {
    perf: {
      type: "boolean",
      default: false,
      description: "include p50/p95/p99 per event over the last 30 days",
    },
    days: {
      type: "string",
      description: "perf window in days (default 30)",
    },
    event: {
      type: "string",
      description: "only these metric events (comma-separated, e.g. search,hook:recall:hits)",
    },
  },
  run: async ({ args }) =>
    withGeoplana(async (p) => {
      const days = args.days ? Number(args.days) : 30
      // evidence-based recall quality, computed from the query log
      const base = {
        ...p.retention.stats(),
        quality: p.retention.qualityReport(days),
        optimizer: p.optimizer.status(days),
        // aggregate health vs drill-down: point at the report family
        drillDown:
          "geoplana report --type timeline (per-decision) | geoplana report --type flow --session <id> (per-session)",
      }
      if (!args.perf) return print(base)
      const { aggregateMetrics } = await import("../core/metrics.js")
      const since = Date.now() - days * 86_400_000
      const rows = p.storage.metricsSince(since)
      const wanted = args.event
        ? new Set(
            args.event
              .split(",")
              .map((e) => e.trim())
              .filter(Boolean),
          )
        : null
      const perf = aggregateMetrics(rows).filter((m) => !wanted || wanted.has(m.event))
      print({
        ...base,
        perf: {
          windowDays: days,
          // metric rows are pruned with the hot window, so the sample history
          // can be shorter than the requested window - report it instead of
          // pretending the full window is covered
          oldestSampleAt: rows.length > 0 ? rows[rows.length - 1]!.createdAt : null,
          events: perf,
        },
      })
    }),
})

async function runTimeline(args: {
  days?: string
  limit?: string
  all?: boolean
  json?: boolean
  html?: boolean
  output?: string
  view?: string
}): Promise<void> {
  return withGeoplana((p) => {
    const days = args.days ? Number(args.days) : 30
    const limit = args.limit ? Number(args.limit) : 20
    const sinceMs = Date.now() - days * 86_400_000
    const result = p.storage.decisionTimeline({
      sinceMs,
      limit,
      includeSuperseded: args.all === true,
    })
    const queryLog = loadConfig().metrics.queryLog !== false
    if (args.html) {
      const html = renderTimelineHtml(result, {
        days,
        queryLog,
        view: args.view === "dev" ? "dev" : "user",
      })
      const outputPath = resolvePath(args.output ?? "geoplana-timeline.html")
      writeFileSync(outputPath, html, "utf8")
      process.stdout.write(`HTML report written to ${outputPath}\n`)
      return
    }
    if (args.json) return print(timelineJson(result, days, sinceMs))
    process.stdout.write(renderTimeline(result, { days, queryLog }))
  })
}

const timeline = defineCommand({
  meta: {
    name: "timeline",
    description: "Check decisions I saved were actually recalled, and whether they helped",
  },
  args: {
    days: { type: "string", description: "show the last N days (default 30)" },
    limit: {
      type: "string",
      description: "max decision memories listed, newest first (default 20)",
    },
    all: { type: "boolean", default: false, description: "include superseded decisions (marked)" },
    json: {
      type: "boolean",
      default: false,
      description: "emit the same data as JSON for scripting",
    },
    html: {
      type: "boolean",
      default: false,
      description: "write a self-contained HTML report (offline, no JS)",
    },
    output: { type: "string", description: "HTML output path (default geoplana-timeline.html)" },
    view: {
      type: "string",
      description: "HTML report view: user (value highlights, default) or dev (troubleshooting)",
    },
  },
  run: async ({ args }) => runTimeline(args),
})

const flow = defineCommand({
  meta: {
    name: "flow",
    description:
      "Show a session's conversation flow with memory recalls, decision impacts and corrections",
  },
  args: {
    session: {
      type: "string",
      description: "session id to inspect; omitted = list recent sessions",
    },
    days: { type: "string", description: "show the last N days (default 30)" },
    json: { type: "boolean", default: false, description: "emit nodes and edges as JSON" },
    html: {
      type: "boolean",
      default: false,
      description: "write a self-contained HTML flow report",
    },
    output: { type: "string", description: "HTML output path (default geoplana-flow.html)" },
  },
  run: async ({ args }) => runFlow(args),
})

async function runFlow(args: {
  session?: string
  days?: string
  json?: boolean
  html?: boolean
  output?: string
}): Promise<void> {
  return withGeoplana(async (p) => {
    const days = args.days ? Number(args.days) : 30
    const sinceMs = Date.now() - days * 86_400_000
    const result = p.storage.sessionFlow({ sessionId: args.session, sinceMs })
    if (result.mode === "sessions") {
      if (args.json) return print(result)
      process.stdout.write(renderSessionsText(result, days))
      return
    }
    const { influenceEdges } = await import("../core/flow.js")
    const view = { ...result, edges: influenceEdges(p.storage, result.nodes) }
    if (args.json) return print(view)
    if (args.html) {
      const outputPath = resolvePath(args.output ?? "geoplana-flow.html")
      writeFileSync(outputPath, renderFlowHtml(view, { days }), "utf8")
      process.stdout.write(`HTML report written to ${outputPath}\n`)
      return
    }
    process.stdout.write(renderFlowText(view))
  })
}

/**
 * The report umbrella: ONE canonical entry for the observability family.
 * New report types arrive as new --type values instead of new top-level
 * commands; timeline and flow stay as compatibility aliases. --type
 * selects the DATA MODEL (never conflated with timeline's --view, which
 * only picks the rendering style), and flags are validated per type so
 * there is no polymorphic behavior.
 */
const report = defineCommand({
  meta: {
    name: "report",
    description:
      "Observability reports: --type timeline (decisions over time, default) or flow (session causality)",
  },
  args: {
    type: { type: "string", default: "timeline", description: "timeline | flow" },
    session: {
      type: "string",
      description: "flow only: session id; omitted = list recent sessions",
    },
    days: { type: "string", description: "show the last N days (default 30)" },
    limit: { type: "string", description: "timeline only: max decisions listed (default 20)" },
    all: {
      type: "boolean",
      default: false,
      description: "timeline only: include superseded decisions",
    },
    json: {
      type: "boolean",
      default: false,
      description: "emit the same data as JSON for scripting",
    },
    html: {
      type: "boolean",
      default: false,
      description: "write a self-contained HTML report (offline, no JS)",
    },
    output: { type: "string", description: "HTML output path" },
    view: { type: "string", description: "timeline only: HTML view user (default) or dev" },
  },
  run: async ({ args }) => {
    if (args.type === "timeline") {
      if (args.session) {
        process.stderr.write("--session only applies to --type flow\n")
        process.exit(2)
      }
      return runTimeline(args)
    }
    if (args.type === "flow") {
      if (args.view) {
        process.stderr.write("--view only applies to --type timeline\n")
        process.exit(2)
      }
      return runFlow(args)
    }
    process.stderr.write(`unknown report type: ${args.type} (expected timeline | flow)\n`)
    process.exit(2)
  },
})

const doctor = defineCommand({
  meta: {
    name: "doctor",
    description: "Check schema compatibility and database integrity",
  },
  run: async () =>
    withGeoplana((p) => {
      const version = p.storage.schemaVersion()
      print({
        appVersion: APP_VERSION,
        build: buildFingerprint(),
        schemaVersion: version,
        supportedSchemaVersion: MIGRATIONS.length,
        upToDate: version === MIGRATIONS.length,
        integrity: p.storage.integrityCheck(),
        migrations: p.storage.migrationHistory(),
      })
    }),
})

const gc = defineCommand({
  meta: {
    name: "gc",
    description:
      "Run retention GC: compress old episodes, export cold archives, evict stale memories",
  },
  args: {
    dryRun: {
      type: "boolean",
      default: false,
      alias: ["dry-run"],
      description: "report only, no changes",
    },
  },
  run: async ({ args }) => withGeoplana((p) => print(p.retention.gc({ dryRun: args.dryRun }))),
})

const migrate = defineCommand({
  meta: {
    name: "migrate",
    description:
      "Re-scope existing memories: promote durable statements from session scope into the shared scope",
  },
  args: {
    dryRun: {
      type: "boolean",
      default: false,
      alias: ["dry-run"],
      description: "preview only, do not write",
    },
  },
  run: async ({ args }) => withGeoplana((p) => print(p.migrate.run({ dryRun: args.dryRun }))),
})

// ---------------------------------------------------------------------------
// Universal hook core: `geoplana hook <event>`
// ---------------------------------------------------------------------------

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "{}"
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

const hook = defineCommand({
  meta: {
    name: "hook",
    description:
      "Universal agent hook handler: reads event JSON from stdin, writes result to stdout",
  },
  args: {
    event: {
      type: "positional",
      required: true,
      description: "session-start|turn-end|pre-compact|recall|session-end",
    },
    agent: {
      type: "string",
      default: "generic",
      description: "input/output dialect: generic | claude",
    },
  },
  run: async ({ args }) => {
    const { HOOK_EVENTS, normalizeClaudePayload } = await import("../hooks/events.js")
    const { handleEvent } = await import("../hooks/handler.js")
    const event = args.event as (typeof HOOK_EVENTS)[number]
    if (!HOOK_EVENTS.includes(event)) {
      process.stderr.write(`unknown hook event: ${args.event}\n`)
      process.exit(2)
    }

    let raw: Record<string, unknown> = {}
    try {
      const stdin = await readStdin()
      if (stdin.trim()) raw = JSON.parse(stdin) as Record<string, unknown>
    } catch {
      raw = {}
    }

    const p = open()
    try {
      const payload =
        args.agent === "claude" ? normalizeClaudePayload(event, raw) : { ...raw, agent: args.agent }
      // hybrid read path: prefetch in this async shell; one-shot process
      // also drains in-flight vector writes from captures before exit
      const queryVector =
        event === "recall"
          ? await p.embedQuery(String(payload.userText ?? "").slice(0, 500))
          : undefined
      const result = handleEvent(p, event, payload, { queryVector })
      await p.memories.flushEmbeddings()

      if (args.agent === "claude") {
        // claude code output contract
        if (event === "session-start" && result.text) {
          process.stdout.write(`${result.text}\n`)
        } else if (event === "recall" && result.text) {
          process.stdout.write(
            `${JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "UserPromptSubmit",
                additionalContext: result.text,
              },
            })}\n`,
          )
        }
        // other events: no stdout output expected
      } else {
        process.stdout.write(
          `${JSON.stringify({ text: result.text ?? null, ...(result.json ?? {}) })}\n`,
        )
      }
    } finally {
      p.close()
    }
  },
})

const setup = defineCommand({
  meta: {
    name: "setup",
    description: "Set up agent wiring for geoplana (claude-code | opencode)",
  },
  args: {
    agent: {
      type: "positional",
      required: true,
      description: "claude-code | opencode",
    },
    dryRun: {
      type: "boolean",
      default: false,
      alias: ["dry-run"],
      description: "preview only, do not write",
    },
  },
  run: async ({ args }) => {
    const { installClaudeCode, installOpencode } = await import("../hooks/install.js")
    if (args.agent === "claude-code" || args.agent === "claude") {
      print(installClaudeCode({ dryRun: args.dryRun }))
    } else if (args.agent === "opencode") {
      print(installOpencode({ dryRun: args.dryRun }))
    } else {
      process.stderr.write(`unknown agent: ${args.agent}\n`)
      process.exit(2)
    }
  },
})

// ---------------------------------------------------------------------------
// episodes: browse the lossless archive layer
// ---------------------------------------------------------------------------

const episodesList = defineCommand({
  meta: { name: "list", description: "List archived episodes" },
  args: {
    namespace: { type: "string", description: "comma-separated namespaces" },
    session: { type: "string", description: "filter by session id" },
    kind: {
      type: "string",
      description: "message|tool_event|compaction_snapshot|note",
    },
    limit: { type: "string" },
  },
  run: async ({ args }) =>
    withGeoplana((p) =>
      print(
        p.storage.listEpisodes({
          namespaces: args.namespace ? args.namespace.split(",").map((s) => s.trim()) : undefined,
          sessionId: args.session,
          kind: args.kind as never,
          limit: args.limit ? Number(args.limit) : undefined,
        }),
      ),
    ),
})

const episodesGet = defineCommand({
  meta: {
    name: "get",
    description: "Fetch an episode by id (compressed ones decompress transparently)",
  },
  args: { id: { type: "positional", required: true } },
  run: async ({ args }) => withGeoplana((p) => print(p.storage.getEpisode(args.id))),
})

const episodes = defineCommand({
  meta: { name: "episodes", description: "Browse the lossless episode archive" },
  subCommands: { list: episodesList, get: episodesGet },
})

// ---------------------------------------------------------------------------
// export / import (backup & migration)
// ---------------------------------------------------------------------------

const exportCmd = defineCommand({
  meta: {
    name: "export",
    description: "Export the store to a versioned JSONL(.gz) file",
  },
  args: {
    output: { type: "string", required: true },
    layer: {
      type: "string",
      default: "all",
      description: "all|memories|episodes",
    },
  },
  run: async ({ args }) =>
    withGeoplana(async (p) => {
      const { exportAll } = await import("../core/transfer.js")
      print(await exportAll(p.storage, args.output, args.layer as never))
    }),
})

const importCmd = defineCommand({
  meta: {
    name: "import",
    description: "Import a geoplana export/backup file (existing ids are skipped)",
  },
  args: {
    file: { type: "positional", required: true },
    dryRun: {
      type: "boolean",
      default: false,
      alias: ["dry-run"],
      description: "preview only, do not write",
    },
  },
  run: async ({ args }) =>
    withGeoplana(async (p) => {
      const { importFrom } = await import("../core/transfer.js")
      const result = await importFrom(p.storage, args.file, { dryRun: args.dryRun })
      return print(args.dryRun ? { dryRun: true, ...result } : result)
    }),
})

const autotune = defineCommand({
  meta: {
    name: "autotune",
    description:
      "Self-tuning optimizer: replay labeled query evidence and promote better scoring params (docs/SELF-TUNING.md)",
  },
  args: {
    dryRun: {
      type: "boolean",
      default: true,
      alias: ["dry-run"],
      description:
        "evaluate candidates and print the report without writing (default true; pass --no-dry-run to apply)",
    },
    days: {
      type: "string",
      description: "evidence window in days (default 30)",
    },
    reset: {
      type: "boolean",
      default: false,
      description: "restore all params to code defaults as a new auditable generation",
    },
  },
  run: async ({ args }) =>
    withGeoplana((p) => {
      if (args.reset) {
        return print({ reset: true, ...p.optimizer.reset() })
      }
      const days = args.days ? Number(args.days) : p.config.optimizer.windowDays
      return print(p.optimizer.optimize(days, args.dryRun))
    }),
})

const main = defineCommand({
  meta: {
    name: "geoplana",
    description:
      "Universal external memory for AI agents - durable facts, decisions, and errors recalled across sessions and tools",
    version: APP_VERSION,
  },
  run: async () => {
    // MCP clients (mcp-proxy, glama hosted instances) often spawn the bare
    // binary with NO arguments. Piped stdio means an agent, not a human:
    // serve MCP instead of printing usage and dying on "No command
    // specified" - the 2026-12-12 glama instance failure was exactly this.
    if (!process.stdout.isTTY) return serveMcp()
    // interactive terminal: classic usage + exit 1
    const text = await renderUsage(main, undefined)
    process.stdout.write(`${text}\n`)
    process.stderr.write("No command specified.\n")
    process.exit(1)
  },
  subCommands: {
    save,
    get,
    view: get, // industry-standard aliases (git/gh style)
    update,
    delete: del,
    rm: del,
    list,
    ls: list,
    search,
    capture,
    context,
    resolve,
    episodes,
    export: exportCmd,
    import: importCmd,
    mcp,
    stats,
    timeline,
    flow,
    report,
    gc,
    migrate,
    rescope: migrate, // clearer name: re-scope memories into shared scopes, NOT schema migrations
    autotune,
    optimizer: autotune, // same engine as optimizer.enabled and stats' optimizer.status
    doctor,
    hook,
    setup,
    // note: no `install` alias - project convention is `setup` (see README)
  },
})

// citty's help renders name/description/version verbatim from meta, so wrap
// its renderer: (1) hide alias entries from the root command table (aliases
// stay fully functional, listed once in a note instead of duplicated rows),
// (2) append an author/homepage/license footer on the root screen.
const ROOT_HELP_FOOTER = [
  "Author:   yungkei (https://github.com/yungkei)",
  "Homepage: https://github.com/yungkei/geoplana",
  "License:  Apache-2.0",
  "Copyright 2026 yungkei",
].join("\n")

/** Split subCommands into primary entries and alias -> primary-name pairs. */
function primaryCommands<T extends ArgsDef>(
  cmd: CommandDef<T>,
): {
  command: CommandDef<T>
  aliases: string[]
} {
  const entries = Object.entries((cmd.subCommands ?? {}) as Record<string, unknown>)
  const primaryOf = new Map<unknown, string>()
  const filtered: Record<string, unknown> = {}
  const aliases: string[] = []
  for (const [name, sub] of entries) {
    const primary = primaryOf.get(sub)
    if (primary !== undefined) {
      aliases.push(`${name}=${primary}`)
    } else {
      primaryOf.set(sub, name)
      filtered[name] = sub
    }
  }
  return { command: { ...cmd, subCommands: filtered } as CommandDef<T>, aliases }
}

async function showHelp<T extends ArgsDef>(
  cmd: CommandDef<T>,
  parent?: CommandDef<T>,
): Promise<void> {
  try {
    let target = cmd
    let aliasNote = ""
    if (!parent && cmd.subCommands) {
      const { command, aliases } = primaryCommands(cmd)
      target = command
      if (aliases.length > 0) aliasNote = `Aliases: ${aliases.join(", ")}\n`
    }
    const text = await renderUsage(target, parent)
    console.log(text + (aliasNote ? `\n${aliasNote}\n` : "\n"))
    if (!parent) console.log(ROOT_HELP_FOOTER)
  } catch (error) {
    console.error(error)
  }
}

runMain(main, { showUsage: showHelp })
