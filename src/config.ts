import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { z } from "zod"

export const ConfigSchema = z.object({
  /** absolute path of the sqlite database file */
  dbPath: z.string().optional(),
  embedding: z
    .object({
      provider: z.enum(["none", "local", "openai"]).default("none"),
      model: z.string().optional(),
      apiKey: z.string().optional(),
      baseUrl: z.string().optional(),
      dimensions: z.number().int().optional(),
    })
    .default({ provider: "none" }),
  capture: z
    .object({
      /** skip structured extraction for events larger than this (chars) */
      maxExtractChars: z.number().int().default(20000),
      /**
       * off = deterministic keyword extractors run on capture (default).
       * host = lossless episode archive only; semantic memory writing comes
       * from host-model consolidation via memory_consolidate/memory_apply.
       */
      extractionMode: z.enum(["off", "host"]).default("off"),
      /**
       * Optional regex-based secondary writers. Both DEFAULT OFF (measured
       * noise audit 2026-12-26: together they produced >75% of new active
       * noise - quoted/meta discussion slices from aiDerived and harness
       * synthetic-message QA pairs from qaDerived).
       */
      aiDerived: z.boolean().default(false),
      qaDerived: z.boolean().default(false),
    })
    .default({ maxExtractChars: 20000, extractionMode: "off", aiDerived: false, qaDerived: false }),
  recall: z
    .object({
      /** classify the prompt's intent and soft-boost matching memory types */
      intent: z.boolean().default(true),
      /** widen search queries with concept synonyms and intent-scoped terms */
      expansion: z.boolean().default(true),
      /** memories returned per recall injection */
      limit: z.number().int().min(1).max(20).default(3),
      /** print a one-line stderr notice whenever a recall surfaces memories */
      notice: z.boolean().default(false),
      /**
       * UMP read protocol (Phase 0 anti-pollution). All bounded, all
       * deterministic; memory writes are never deleted by this policy.
       */
      channelSeparation: z.boolean().default(true),
      /** max rule-channel items per recall injection */
      ruleBudget: z.number().int().min(0).max(5).default(1),
      /** absolute evidence floor: minimum fraction of query content tokens matched in content */
      minCoverage: z.number().min(0).max(1).default(0.2),
      /** minimum concept-bridge corroborations for expansion-only matches to inject */
      minBridge: z.number().int().min(1).max(6).default(2),
      /** implicit credit: cool down memories repeatedly injected and not used */
      implicitCredit: z.boolean().default(true),
      /** user turns an injected memory has to be used before counting ignored */
      ignoreWindowTurns: z.number().int().min(1).max(10).default(1),
      /** consecutive ignored windows before a cooldown starts */
      cooldownInjections: z.number().int().min(1).max(20).default(3),
      /** how many recall cycles a cooled-down memory is suppressed */
      cooldownTurns: z.number().int().min(1).max(50).default(5),
      /** contextualize deictic/underspecified prompts with session entities */
      queryContextualization: z.boolean().default(true),
      /** how many recent user messages supply contextual entities */
      contextWindowTurns: z.number().int().min(1).max(10).default(4),
      /** max contextual entity terms added to a deictic query */
      maxContextTerms: z.number().int().min(1).max(16).default(6),
      /** max non-pinned recent items in the automatic session-start bundle */
      sessionStartRecentLimit: z.number().int().min(0).max(20).default(5),
      /** small bounded context-fit tilt among already-evidence-qualified candidates */
      contextFitBoost: z.number().min(0).max(0.3).default(0.15),
    })
    .default({
      intent: true,
      expansion: true,
      limit: 3,
      notice: false,
      channelSeparation: true,
      ruleBudget: 1,
      minCoverage: 0.2,
      minBridge: 2,
      implicitCredit: true,
      ignoreWindowTurns: 1,
      cooldownInjections: 3,
      cooldownTurns: 5,
      queryContextualization: true,
      contextWindowTurns: 4,
      maxContextTerms: 6,
      sessionStartRecentLimit: 5,
      contextFitBoost: 0.15,
    }),
  metrics: z
    .object({
      /**
       * record every search as a query-log episode (truncated query,
       * namespaces, surfaced hits with branch tags). This is the evidence
       * the recall quality report is computed from - disabling it blinds
       * the zero-hit measurement
       */
      queryLog: z.boolean().default(true),
    })
    .default({ queryLog: true }),
  optimizer: z
    .object({
      /** run autotune on MCP server start (docs/SELF-TUNING.md §7.5) */
      enabled: z.boolean().default(false),
      /** evidence window in days for the optimizer */
      windowDays: z.number().min(1).default(30),
    })
    .default({ enabled: false, windowDays: 30 }),
  retention: z
    .object({
      /** days an episode stays fully searchable (hot) before compression */
      hotDays: z.number().min(0).default(30),
      /** hot window for compaction snapshots (kept longer: only full record) */
      snapshotHotDays: z.number().min(0).default(90),
      /**
       * days after which compressed episodes are exported to cold archive
       * files and removed from the DB.
       * -1 = keep warm tier forever (industry convention: Kafka retention.ms,
       * Redis TTL); 0 = export immediately after compression (minimal DB).
       */
      coldDays: z.number().min(-1).default(365),
      /** memories below this effective score are evicted (0 disables) */
      evictThreshold: z.number().min(0).default(0.02),
      /** memories younger than this are never evicted */
      protectRecentDays: z.number().min(0).default(14),
      /** DB size quota; GC escalates when exceeded. 0 = unlimited */
      maxStorageMb: z.number().min(0).default(500),
      /** run GC when the MCP server starts */
      autoGc: z.boolean().default(true),
    })
    .default({
      hotDays: 30,
      snapshotHotDays: 90,
      coldDays: 365,
      evictThreshold: 0.02,
      protectRecentDays: 14,
      maxStorageMb: 500,
      autoGc: true,
    }),
})
export type Config = z.infer<typeof ConfigSchema>

export function geoplanaHome(): string {
  const env = process.env.GEOPLANA_HOME ?? process.env.PLANARIA_HOME // PLANARIA_HOME: legacy name, pre-rename
  let home: string
  if (env) {
    home = resolve(env)
  } else {
    const fresh = join(homedir(), ".geoplana")
    const legacy = join(homedir(), ".planaria")
    // keep serving the pre-rename data dir until the user moves it
    home = !existsSync(fresh) && existsSync(legacy) ? legacy : fresh
  }
  mkdirSync(home, { recursive: true })
  return home
}

export function loadConfig(): Config {
  const home = geoplanaHome()
  const path = join(home, "config.json")
  let raw: unknown = {}
  if (existsSync(path)) {
    raw = JSON.parse(readFileSync(path, "utf8"))
  }
  const cfg = ConfigSchema.parse(raw)
  // hybrid retrieval opt-in (docs/EMBEDDING-DESIGN.md): env wins over the
  // file, and the default stays OFF with zero behavior change
  if (process.env.GEOPLANA_EMBED === "1") {
    cfg.embedding = {
      ...cfg.embedding,
      provider: "local",
      model: process.env.GEOPLANA_EMBED_MODEL ?? cfg.embedding.model,
      baseUrl: process.env.GEOPLANA_EMBED_URL ?? cfg.embedding.baseUrl,
    }
  }
  if (!cfg.dbPath) {
    const freshDb = join(home, "geoplana.db")
    const legacyDb = join(home, "planaria.db")
    cfg.dbPath = !existsSync(freshDb) && existsSync(legacyDb) ? legacyDb : freshDb
  }
  return cfg
}
