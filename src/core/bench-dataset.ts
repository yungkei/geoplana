import type { MemoryType } from "../types.js"

// ---------------------------------------------------------------------------
// Bundled search-quality benchmark dataset.
//
// Neutral fixture: generic software-project scenarios, no personal data, no
// fixture depends on any real installation. English entries plus a few
// Chinese entries to exercise the multilingual FTS path. `runBench` (see
// test/bench.test.ts) seeds these memories into a fresh in-memory store and
// scores the queries — a dev-side regression gate, not a shipped command.
// ---------------------------------------------------------------------------

export interface BenchMemory {
  id: string
  type: MemoryType
  content: string
}

export interface BenchCase {
  id: string
  query: string
  /** ids of memories considered relevant for this query */
  expect: string[]
}

export interface BenchDataset {
  memories: BenchMemory[]
  cases: BenchCase[]
}

/**
 * Semantic-gap probes: paraphrase / cross-lingual / conceptual queries whose
 * targets share little or no vocabulary with the query. FTS misses most of
 * these by design; the track exists to quantify that gap over time and to
 * evaluate future fixes (query expansion, optional embeddings) with data.
 */
export const BENCH_GAP_CASES: BenchCase[] = [
  {
    id: "p1",
    query: "the warehouse sync keeps timing out",
    expect: ["m9"],
  },
  {
    id: "p2",
    query: "the compile step is broken since the upgrade",
    expect: ["m10"],
  },
  {
    id: "p3",
    query: "what is the database connection pool limit",
    expect: ["m13"],
  },
  {
    id: "p4",
    query: "how to prepare this machine for coding",
    expect: ["m6"],
  },
  {
    id: "p5",
    query: "where should I look when reviewing a pull request",
    expect: ["m16"],
  },
  {
    id: "p6",
    query: "deployment frequency strategy for the web tier",
    expect: ["m1"],
  },
  {
    id: "p7",
    query: "published artifacts must not be checked in",
    expect: ["m4"],
  },
  {
    id: "p8",
    query: "缓存层为什么要换成 Valkey",
    expect: ["m2"],
  },
]

export const BENCH_DATASET: BenchDataset = {
  memories: [
    {
      id: "m1",
      type: "decision",
      content:
        "Chose rolling releases for the web service deploy pipeline instead of fixed monthly windows",
    },
    {
      id: "m2",
      type: "decision",
      content: "Switched the cache layer from Redis to Valkey for license compatibility",
    },
    {
      id: "m3",
      type: "preference",
      content: "Always use two-space indentation in TypeScript config files",
    },
    {
      id: "m4",
      type: "preference",
      content: "Never commit generated build artifacts to the repository",
    },
    {
      id: "m5",
      type: "instruction",
      content:
        "Run the full test gate before every release: unit tests, smoke tests, lint, and typecheck",
    },
    {
      id: "m6",
      type: "instruction",
      content: "Set up local development with docker compose: db, cache, and queue services first",
    },
    {
      id: "m7",
      type: "fact",
      content:
        "The staging environment uses the eu-central region with a read replica for reporting",
    },
    {
      id: "m8",
      type: "fact",
      content: "Nightly sync job transfers analytics events to the warehouse at 02:30 UTC",
    },
    {
      id: "m9",
      type: "error",
      content:
        "Sync job failed with ETIMEDOUT when the warehouse endpoint rate-limits bulk inserts",
    },
    {
      id: "m10",
      type: "error",
      content: "Build broke after upgrading the bundler: the chunk splitting config schema changed",
    },
    {
      id: "m11",
      type: "context",
      content: "Currently migrating the billing service to the new event-driven pipeline",
    },
    {
      id: "m12",
      type: "context",
      content: "Next step: wire the retry queue metrics into the status dashboard",
    },
    {
      id: "m13",
      type: "fact",
      content: "数据库连接池上限固定为 20，超过后请求排队等待",
    },
    {
      id: "m14",
      type: "decision",
      content: "文档站点的搜索后端决定采用本地索引而不是托管服务",
    },
    {
      id: "m15",
      type: "instruction",
      content: "发布前先在预发环境跑一遍完整回归，再推送正式标签",
    },
    {
      id: "m16",
      type: "preference",
      content: "代码评审时优先检查错误处理路径而不是主流程",
    },
  ],
  cases: [
    {
      id: "q1",
      query: "why did we choose rolling releases for the web service",
      expect: ["m1"],
    },
    {
      id: "q2",
      query: "why switch the cache to Valkey",
      expect: ["m2"],
    },
    {
      id: "q3",
      query: "how do I set up the local development environment",
      expect: ["m6"],
    },
    {
      id: "q4",
      query: "what are the indentation conventions for config files",
      expect: ["m3"],
    },
    {
      id: "q5",
      query: "sync job failed with a timeout error",
      expect: ["m9"],
    },
    {
      id: "q6",
      query: "build broke after upgrading the bundler",
      expect: ["m10"],
    },
    {
      id: "q7",
      query: "status and next steps for the billing migration",
      expect: ["m11", "m12"],
    },
    {
      id: "q8",
      query: "which region does the staging environment use",
      expect: ["m7"],
    },
    {
      id: "q9",
      query: "数据库连接池上限是多少",
      expect: ["m13"],
    },
    {
      id: "q10",
      query: "发布前需要做什么",
      expect: ["m15"],
    },
    {
      id: "q11",
      query: "what should run before every release",
      expect: ["m5"],
    },
    {
      id: "q12",
      query: "rules about committing generated build artifacts",
      expect: ["m4"],
    },
  ],
}
