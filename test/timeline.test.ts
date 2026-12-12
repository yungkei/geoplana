// Timeline tests (docs/TIMELINE-DESIGN.md section 7): the storage
// aggregation and the pure renderer, no CLI spawn needed.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { beforeAll, describe, expect, it } from "vitest"
import { renderTimeline, summarize, timelineJson } from "../src/cli/timeline.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Memory } from "../src/types.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-timeline-"))
})

const NOW = Date.now()
const DAY = 86_400_000

function makeStorage(): SqliteStorage {
  return new SqliteStorage(openMemoryDatabase())
}

function decision(
  storage: SqliteStorage,
  id: string,
  createdAt: number,
  supersededBy: string | null = null,
): void {
  const memory: Memory = {
    id,
    namespace: "global",
    type: "decision",
    content: `content of ${id}`,
    summary: null,
    tags: [],
    metadata: {},
    importance: 0.5,
    pinned: false,
    supersededBy,
    sourceEpisodeId: null,
    contentHash: `hash-${id}`,
    accessCount: 0,
    createdAt,
    updatedAt: createdAt,
    lastAccessedAt: null,
  }
  storage.insertMemory(memory)
}

function queryEpisode(
  storage: SqliteStorage,
  id: string,
  createdAt: number,
  hits: Array<Record<string, unknown>>,
  compressed = false,
): void {
  storage.insertEpisode({
    id,
    namespace: "global",
    sessionId: null,
    kind: "query",
    content: `query ${id}`,
    metadata: { hits },
    contentHash: `qh-${id}`,
    createdAt,
    compressed,
    digest: compressed ? "digest" : null,
  })
  // insertEpisode always stores hot rows; compression is its own path,
  // so the fixture must go through it to look like a real warm-tier row
  if (compressed) storage.markEpisodeCompressed(id, gzipSync(`query ${id}`), "digest")
}

/** two decisions; d1 has an unlabeled + a useful recall, d2 none; one compressed log */
function seeded(): SqliteStorage {
  const storage = makeStorage()
  decision(storage, "d1", NOW - 10 * DAY)
  decision(storage, "d2", NOW - 5 * DAY)
  queryEpisode(storage, "q1", NOW - 9 * DAY, [{ id: "d1", rank: 2, branch: "like" }])
  queryEpisode(storage, "q2", NOW - 8 * DAY, [{ id: "d1", rank: 1, branch: "fts", useful: true }])
  queryEpisode(storage, "q3", NOW - 7 * DAY, [{ id: "d1", rank: 5, branch: "fts" }], true)
  return storage
}

describe("decisionTimeline storage", () => {
  it("groups newest-first, recalls oldest-first, skips compressed logs", () => {
    const storage = seeded()
    const result = storage.decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    expect(result.decisions.map((entry) => entry.memory.id)).toEqual(["d2", "d1"])
    const d1 = result.decisions[1]!
    expect(d1.recalls.map((recall) => recall.outcome)).toEqual(["unlabeled", "useful"])
    expect(d1.recalls.map((recall) => recall.rank)).toEqual([2, 1])
    expect(d1.recalls.map((recall) => recall.branch)).toEqual(["like", "fts"])
    expect(result.decisions[0]!.recalls).toHaveLength(0)
    expect(result.compressedSkipped).toBe(1)
  })

  it("superseded decisions are excluded unless requested", () => {
    const storage = makeStorage()
    decision(storage, "d1", NOW - 1 * DAY)
    decision(storage, "d2", NOW - 2 * DAY, "d1")
    const active = storage.decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    expect(active.decisions.map((entry) => entry.memory.id)).toEqual(["d1"])
    const all = storage.decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: true,
    })
    expect(all.decisions.map((entry) => entry.memory.id)).toEqual(["d1", "d2"])
  })

  it("caps recalls per decision at 10, keeping the earliest", () => {
    const storage = makeStorage()
    decision(storage, "d1", NOW - 20 * DAY)
    for (let i = 0; i < 12; i++) {
      queryEpisode(storage, `q${i}`, NOW - (15 - i) * DAY, [{ id: "d1", rank: 1, branch: "fts" }])
    }
    const result = storage.decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    const recalls = result.decisions[0]!.recalls
    expect(recalls).toHaveLength(10)
    expect(recalls[0]!.query).toBe("query q0")
    expect(recalls[9]!.query).toBe("query q9")
  })
})

describe("timeline rendering", () => {
  it("shows markers, group order, never-recalled line and the summary", () => {
    const result = seeded().decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    const text = renderTimeline(result, { days: 30, queryLog: true })
    expect(text).toContain("(2 decisions, 2 queries, 1 labeled)")
    expect(text.indexOf("d2...")).toBeLessThan(text.indexOf("d1..."))
    expect(text).toContain("(never recalled)")
    expect(text).toMatch(/ {2}\+\d{2}-\d{2} \d{2}:\d{2} {2}rank 1 branch=fts/)
    expect(text).toMatch(/ {2}#\d{2}-\d{2} \d{2}:\d{2} {2}rank 2 branch=like/)
    expect(text).toContain(
      "summary: 2 decisions | 2 recalls | 1 useful | 0 useless | 1 unlabeled | 1 compressed query logs skipped",
    )
  })

  it("notes when the query log is disabled", () => {
    const result = seeded().decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    expect(renderTimeline(result, { days: 30, queryLog: false })).toContain(
      "metrics.queryLog is off",
    )
  })

  it("empty store: friendly line, exit-code-free, and a stable --json shape", () => {
    const storage = makeStorage()
    const result = storage.decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    expect(renderTimeline(result, { days: 30, queryLog: true })).toBe(
      "no decision memories in the last 30 days\n",
    )
    const json = timelineJson(result, 30, 123)
    expect(json.window).toEqual({ days: 30, sinceMs: 123 })
    expect(json.decisions).toEqual([])
    expect(json.summary).toEqual({
      decisions: 0,
      recalls: 0,
      useful: 0,
      useless: 0,
      unlabeled: 0,
      compressedSkipped: 0,
    })
  })

  it("--json mirrors the text data: recalled flags and outcomes", () => {
    const result = seeded().decisionTimeline({
      sinceMs: NOW - 30 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    const json = timelineJson(result, 30, 123)
    const decisions = json.decisions as Array<{
      id: string
      recalled: boolean
      recalls: Array<{ outcome: string }>
    }>
    expect(decisions.map((d) => [d.id, d.recalled])).toEqual([
      ["d2", false],
      ["d1", true],
    ])
    expect(decisions[1]!.recalls.map((r) => r.outcome)).toEqual(["unlabeled", "useful"])
    expect(summarize(result).unlabeled).toBe(1)
  })
})
