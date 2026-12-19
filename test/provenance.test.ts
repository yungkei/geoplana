// Provenance value stats tests (P3): per-source aggregation and the
// user-view "memory sources" section.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { renderTimelineHtml } from "../src/cli/timeline-html.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Memory } from "../src/types.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-provenance-"))
})

const NOW = Date.now()
const DAY = 86_400_000

function insertMemory(storage: SqliteStorage, id: string, provenance?: string): void {
  const memory: Memory = {
    id,
    namespace: "global",
    type: "decision",
    content: `content of ${id}`,
    summary: null,
    tags: [],
    metadata: provenance ? { provenance } : {},
    importance: 0.5,
    pinned: false,
    supersededBy: null,
    sourceEpisodeId: null,
    contentHash: `hash-${id}`,
    accessCount: 0,
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
    lastAccessedAt: null,
  }
  storage.insertMemory(memory)
}

describe("provenanceValueStats", () => {
  it("aggregates memories, recalls and outcomes per source", () => {
    const storage = new SqliteStorage(openMemoryDatabase())
    insertMemory(storage, "u1") // no provenance = user_stated
    insertMemory(storage, "a1", "ai_derived")
    insertMemory(storage, "a2", "ai_derived")
    insertMemory(storage, "q1", "qa_derived")
    storage.insertEpisode({
      id: "qlog1",
      namespace: "global",
      sessionId: "s1",
      kind: "query",
      content: "q",
      metadata: {
        hits: [
          { id: "a1", rank: 1, branch: "fts", useful: true },
          { id: "a2", rank: 2, branch: "fts", useless: true },
          { id: "u1", rank: 3, branch: "fts", useful: true },
        ],
      },
      contentHash: "h-qlog1",
      createdAt: NOW - DAY,
      compressed: false,
      digest: null,
    })
    storage.insertEpisode({
      id: "qlog2",
      namespace: "global",
      sessionId: "s1",
      kind: "query",
      content: "q2",
      metadata: { hits: [{ id: "a1", rank: 1, branch: "fts", useful: true }] },
      contentHash: "h-qlog2",
      createdAt: NOW - DAY,
      compressed: false,
      digest: null,
    })
    const stats = storage.provenanceValueStats({ sinceMs: NOW - 2 * DAY })
    expect(stats.user_stated).toEqual({
      memories: 1,
      recalled: 1,
      recalls: 1,
      useful: 1,
      useless: 0,
    })
    expect(stats.ai_derived).toEqual({
      memories: 2,
      recalled: 2,
      recalls: 3,
      useful: 2,
      useless: 1,
    })
    expect(stats.qa_derived).toEqual({
      memories: 1,
      recalled: 0,
      recalls: 0,
      useful: 0,
      useless: 0,
    })
    storage.close()
  })

  it("user view renders the memory sources table with useful rates", () => {
    const result = { decisions: [], compressedSkipped: 0 }
    const html = renderTimelineHtml(result, {
      days: 30,
      queryLog: true,
      provenance: {
        user_stated: { memories: 5, recalled: 4, recalls: 10, useful: 6, useless: 1 },
        ai_derived: { memories: 3, recalled: 2, recalls: 4, useful: 2, useless: 1 },
        qa_derived: { memories: 2, recalled: 0, recalls: 0, useful: 0, useless: 0 },
      },
    })
    expect(html).toContain("memory sources")
    expect(html).toContain("ai_derived")
    expect(html).toContain("qa_derived")
    expect(html).toContain("60%") // user_stated 6/10
    expect(html).toContain("50%") // ai_derived 2/4
    expect(html).toContain("n/a") // qa_derived no recalls
  })
})
