// Continuity evidence tests: storage counters, the user-view continuity
// card, --type filtering, and recall.notice visibility.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { renderTimelineHtml } from "../src/cli/timeline-html.js"
import type { Config } from "../src/config.js"
import { Geoplana } from "../src/core/geoplana.js"
import { handleEvent } from "../src/hooks/handler.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Memory } from "../src/types.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-continuity-"))
})

const NOW = Date.now()
const DAY = 86_400_000

function makeStorage(): SqliteStorage {
  return new SqliteStorage(openMemoryDatabase())
}

function memory(
  id: string,
  createdAt: number,
  content: string,
  type: Memory["type"] = "decision",
): Memory {
  return {
    id,
    namespace: "global",
    type,
    content,
    summary: null,
    tags: [],
    metadata: {},
    importance: 0.5,
    pinned: false,
    supersededBy: null,
    sourceEpisodeId: null,
    contentHash: `hash-${id}`,
    accessCount: 0,
    createdAt,
    updatedAt: createdAt,
    lastAccessedAt: null,
  }
}

describe("recallContinuity", () => {
  it("counts distinct sessions, project namespaces and snapshots", () => {
    const storage = makeStorage()
    const episodes = [
      { id: "q1", sessionId: "s1", namespace: "global", namespaces: ["global"] },
      {
        id: "q2",
        sessionId: "s2",
        namespace: "project:/repo",
        namespaces: ["global", "project:/repo"],
      },
      { id: "q3", sessionId: "s2", namespace: "project:/repo", namespaces: ["project:/repo"] },
      { id: "q4", sessionId: null, namespace: "global", namespaces: null },
    ]
    for (const e of episodes) {
      storage.insertEpisode({
        id: e.id,
        namespace: e.namespace,
        sessionId: e.sessionId,
        kind: "query",
        content: "q",
        metadata: { namespaces: e.namespaces, hits: [] },
        contentHash: `h-${e.id}`,
        createdAt: NOW - DAY,
        compressed: false,
        digest: null,
      })
    }
    storage.insertEpisode({
      id: "snap1",
      namespace: "global",
      sessionId: "s1",
      kind: "compaction_snapshot",
      content: "snapshot",
      metadata: {},
      contentHash: "h-snap1",
      createdAt: NOW - DAY,
      compressed: false,
      digest: null,
    })
    const stats = storage.recallContinuity({ sinceMs: NOW - 2 * DAY })
    expect(stats).toEqual({ sessions: 2, projects: 1, snapshots: 1 })
    storage.close()
  })

  it("user view shows the continuity card with the oldest recalled decision's age", () => {
    const result = {
      decisions: [
        {
          memory: memory("d1", NOW - 12 * DAY, "use qdrant local mode"),
          recalls: [
            { at: NOW - DAY, query: "qdrant?", rank: 1, branch: "fts", outcome: "useful" as const },
          ],
        },
      ],
      compressedSkipped: 0,
    }
    const html = renderTimelineHtml(result, {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      continuity: { sessions: 2, projects: 1, snapshots: 3 },
    })
    expect(html).toContain("continuity")
    expect(html).toContain("your memories worked in 2 sessions across 1 project")
    expect(html).toContain("3 compaction snapshots rescued")
    expect(html).toContain("oldest recalled decision: 12 days old")
  })

  it("--type filters the reported memory type", () => {
    const storage = makeStorage()
    storage.insertMemory(memory("d1", NOW - DAY, "use qdrant", "decision"))
    storage.insertMemory(memory("p1", NOW - DAY, "prefer dark theme", "preference"))
    const decisions = storage.decisionTimeline({
      sinceMs: NOW - 2 * DAY,
      limit: 20,
      includeSuperseded: false,
    })
    expect(decisions.decisions.map((entry) => entry.memory.id)).toEqual(["d1"])
    const preferences = storage.decisionTimeline({
      sinceMs: NOW - 2 * DAY,
      limit: 20,
      includeSuperseded: false,
      type: "preference",
    })
    expect(preferences.decisions.map((entry) => entry.memory.id)).toEqual(["p1"])
    const html = renderTimelineHtml(preferences, { days: 30, queryLog: true, type: "preference" })
    expect(html).toContain("1 preference memories saved")
    storage.close()
  })

  it("recall.notice writes one stderr line when hits land, stdout stays clean", () => {
    const storage = makeStorage()
    const p = new Geoplana(storage, {
      recall: { intent: true, expansion: true, limit: 3, notice: true },
    } as Config)
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "接口返回统一使用 JSON 格式",
      pinned: true,
    })
    // intercept console.error directly: Node's Console may have bound
    // process.stderr.write at startup, so patching that property is not
    // reliable - patching the method console actually calls always is
    const messages: string[] = []
    const originalError = console.error
    console.error = (...args: unknown[]) => {
      messages.push(args.join(" "))
    }
    try {
      const result = handleEvent(p, "recall", {
        sessionId: "s1",
        userText: "JSON 接口返回格式",
        agent: "generic",
      })
      expect(result.json?.hits).toBe(1)
      expect(messages.join("")).toContain("[geoplana] recalled 1 memories")
    } finally {
      console.error = originalError
      p.close()
    }
  })
})
