// Session flow tests (docs/FLOW-DESIGN.md): ordered nodes, session
// isolation, influence-edge honesty (no overlap / wrong order = no
// edge), and the renderers' non-causal wording.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { renderFlowHtml, renderFlowText, renderSessionsText } from "../src/cli/flow.js"
import { influenceEdges } from "../src/core/flow.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Memory } from "../src/types.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-flow-"))
})

const NOW = Date.now()
const MIN = 60_000

function makeStorage(): SqliteStorage {
  return new SqliteStorage(openMemoryDatabase())
}

function insertMemory(
  storage: SqliteStorage,
  id: string,
  content: string,
  extra?: { sourceEpisodeId?: string; supersededBy?: string; at?: number; type?: Memory["type"] },
): void {
  const at = extra?.at ?? NOW
  const memory: Memory = {
    id,
    namespace: "global",
    type: extra?.type ?? "fact",
    content,
    summary: null,
    tags: [],
    metadata: {},
    importance: 0.5,
    pinned: false,
    supersededBy: extra?.supersededBy ?? null,
    sourceEpisodeId: extra?.sourceEpisodeId ?? null,
    contentHash: `hash-${id}`,
    accessCount: 0,
    createdAt: at,
    updatedAt: at,
    lastAccessedAt: null,
  }
  storage.insertMemory(memory)
}

function episode(
  storage: SqliteStorage,
  id: string,
  session: string,
  at: number,
  content: string,
  kind = "message",
  hits?: Array<Record<string, unknown>>,
): void {
  storage.insertEpisode({
    id,
    namespace: "global",
    sessionId: session,
    kind: kind as "message",
    content,
    metadata: hits ? { hits } : {},
    contentHash: `eh-${id}`,
    createdAt: at,
    compressed: false,
    digest: null,
  })
}

/** s1: capture -> recall(mX) -> capture -> decision(source=e2); s2 unrelated */
function seeded(): SqliteStorage {
  const storage = makeStorage()
  insertMemory(storage, "mX", "qdrant local mode works well for bench recall")
  episode(storage, "e1", "s1", NOW - 40 * MIN, "we need a vector store")
  episode(storage, "q1", "s1", NOW - 30 * MIN, "qdrant local store?", "query", [
    { id: "mX", rank: 1, branch: "fts", useful: true },
  ])
  episode(storage, "e2", "s1", NOW - 20 * MIN, "adopting qdrant local mode")
  insertMemory(storage, "mD", "use qdrant local mode for the bench", {
    type: "decision",
    sourceEpisodeId: "e2",
    at: NOW - 10 * MIN,
  })
  episode(storage, "e9", "s2", NOW - 5 * MIN, "unrelated stuff")
  insertMemory(storage, "mE", "prefer dark theme", {
    type: "decision",
    sourceEpisodeId: "e9",
    at: NOW - 4 * MIN,
  })
  return storage
}

describe("sessionFlow storage", () => {
  it("lists recent sessions with event and decision counts", () => {
    const storage = seeded()
    const result = storage.sessionFlow({ sinceMs: NOW - 60 * MIN })
    expect(result.mode).toBe("sessions")
    if (result.mode !== "sessions") return
    const s1 = result.sessions.find((s) => s.id === "s1")!
    expect(s1.events).toBe(3)
    expect(s1.decisions).toBe(1)
    expect(result.sessions.find((s) => s.id === "s2")!.decisions).toBe(1)
  })

  it("orders nodes chronologically and never leaks across sessions", () => {
    const storage = seeded()
    const result = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    expect(result.mode).toBe("flow")
    if (result.mode !== "flow") return
    expect(result.nodes.map((n) => n.kind)).toEqual(["capture", "recall", "capture", "decision"])
    expect(result.nodes.some((n) => n.id === "m:mE")).toBe(false)
    const recall = result.nodes[1]!
    expect(recall.kind === "recall" && recall.hits[0]!.outcome).toBe("useful")
  })

  it("influence edge: same session + later capture + lexical overlap", () => {
    const storage = seeded()
    const result = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (result.mode !== "flow") return
    const edges = influenceEdges(storage, result.nodes)
    expect(edges).toHaveLength(1)
    expect(edges[0]!.from).toBe("e:q1")
    expect(edges[0]!.to).toBe("m:mD")
    expect(edges[0]!.overlap).toBeGreaterThanOrEqual(0.1)
  })

  it("edge honesty: zero overlap or recall after the decision means no edge", () => {
    const storage = makeStorage()
    insertMemory(storage, "mY", "completely different gardening content")
    episode(storage, "q1", "s1", NOW - 30 * MIN, "qdrant?", "query", [
      { id: "mY", rank: 1, branch: "fts" },
    ])
    episode(storage, "e2", "s1", NOW - 20 * MIN, "adopting qdrant")
    insertMemory(storage, "mD", "use qdrant local mode for the bench", {
      type: "decision",
      sourceEpisodeId: "e2",
      at: NOW - 10 * MIN,
    })
    const noOverlap = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (noOverlap.mode === "flow") expect(influenceEdges(storage, noOverlap.nodes)).toHaveLength(0)

    // recall AFTER the decision: temporal rule blocks the edge too
    const storage2 = makeStorage()
    insertMemory(storage2, "mX", "qdrant local mode works well for bench recall")
    episode(storage2, "e2", "s1", NOW - 30 * MIN, "adopting qdrant")
    insertMemory(storage2, "mD", "use qdrant local mode for the bench", {
      type: "decision",
      sourceEpisodeId: "e2",
      at: NOW - 20 * MIN,
    })
    episode(storage2, "q1", "s1", NOW - 10 * MIN, "qdrant?", "query", [
      { id: "mX", rank: 1, branch: "fts" },
    ])
    const late = storage2.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (late.mode === "flow") expect(influenceEdges(storage2, late.nodes)).toHaveLength(0)
  })
})

describe("flow rendering", () => {
  it("text shows recall hits, the association note and the non-causal legend", () => {
    const storage = seeded()
    const result = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (result.mode !== "flow") return
    const view = { ...result, edges: influenceEdges(storage, result.nodes) }
    const text = renderFlowText(view)
    expect(text).toContain('recall     "qdrant local store?"')
    expect(text).toContain("mX  rank 1 fts useful")
    expect(text).toContain("associated with")
    expect(text).toContain("overlap")
    expect(text).toContain("not causal proof")
  })

  it("html links the association to its recall node and escapes content", () => {
    const storage = makeStorage()
    insertMemory(storage, "mX", "qdrant local mode works well for bench recall")
    episode(storage, "q1", "s1", NOW - 30 * MIN, "qdrant <script>?", "query", [
      { id: "mX", rank: 1, branch: "fts", useful: true },
    ])
    episode(storage, "e2", "s1", NOW - 20 * MIN, "adopting qdrant")
    insertMemory(storage, "mD", "use qdrant local mode for the bench", {
      type: "decision",
      sourceEpisodeId: "e2",
      at: NOW - 10 * MIN,
    })
    const result = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (result.mode !== "flow") return
    const html = renderFlowHtml(
      { ...result, edges: influenceEdges(storage, result.nodes) },
      { days: 30 },
    )
    expect(html).toContain('href="#n-e:q1"')
    expect(html).not.toContain("<script")
    expect(html).toContain("&lt;script&gt;")
    expect(html).not.toMatch(/src=|href="http/)
  })

  it("session list text and empty-session friendly lines", () => {
    const storage = seeded()
    const sessions = storage.sessionFlow({ sinceMs: NOW - 60 * MIN })
    if (sessions.mode === "sessions") {
      expect(renderSessionsText(sessions, 30)).toContain("s1")
    }
    const empty = storage.sessionFlow({ sessionId: "nope", sinceMs: NOW - 60 * MIN })
    if (empty.mode === "flow") {
      expect(renderFlowText({ ...empty, edges: [] })).toContain("no events for session nope")
    }
  })
})

describe("flow P2 corrections", () => {
  it("resolve writes a paired correction node; session-less notes are never attributed", () => {
    const storage = makeStorage()
    const p = new Geoplana(storage)
    const a = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Memcached，运维更熟悉",
    }).memory
    const b = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey，部署更简单",
    }).memory
    p.memories.resolve({ newId: b.id, oldId: a.id, action: "keep-new", sessionId: "s-corr" })
    const flow = storage.sessionFlow({ sessionId: "s-corr", sinceMs: NOW - 60 * MIN })
    if (flow.mode !== "flow") return
    const correction = flow.nodes.find((n) => n.kind === "correction")
    expect(correction).toBeDefined()
    if (correction?.kind === "correction") {
      expect(correction.action).toBe("keep-new")
      expect(correction.ids).toEqual([b.id, a.id])
    }
    // without a session id the note must not leak into any session's flow
    const c = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "日志采用 JSON 格式输出，便于采集",
    }).memory
    const d = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "日志采用 JSON 格式输出，兼顾可读性",
    }).memory
    p.memories.resolve({ newId: d.id, oldId: c.id, action: "keep-both" })
    const other = storage.sessionFlow({ sessionId: "s-other", sinceMs: NOW - 60 * MIN })
    if (other.mode === "flow") {
      expect(other.nodes.some((n) => n.kind === "correction")).toBe(false)
    }
    p.close()
  })

  it("update writes an update correction node", () => {
    const storage = makeStorage()
    const p = new Geoplana(storage)
    const m = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "use qdrant local mode",
    }).memory
    p.memories.update(m.id, { content: "use qdrant local mode for the bench", sessionId: "s-upd" })
    const flow = storage.sessionFlow({ sessionId: "s-upd", sinceMs: NOW - 60 * MIN })
    if (flow.mode !== "flow") return
    const correction = flow.nodes.find((n) => n.kind === "correction")
    expect(correction).toBeDefined()
    if (correction?.kind === "correction") {
      expect(correction.event).toBe("update")
      expect(correction.ids).toEqual([m.id])
    }
    p.close()
  })

  it("correction nodes link to the decision they correct", () => {
    const storage = makeStorage()
    episode(storage, "e2", "s1", NOW - 20 * MIN, "adopting qdrant")
    insertMemory(storage, "mD", "use qdrant local mode for the bench", {
      type: "decision",
      sourceEpisodeId: "e2",
      at: NOW - 10 * MIN,
    })
    // a resolve note naming that decision
    storage.insertEpisode({
      id: "n1",
      namespace: "global",
      sessionId: "s1",
      kind: "note",
      content: "resolve keep-new",
      metadata: { event: "resolve", action: "keep-new", ids: ["mD"] },
      contentHash: "nh-n1",
      createdAt: NOW - 5 * MIN,
      compressed: false,
      digest: null,
    })
    const flow = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (flow.mode !== "flow") return
    const html = renderFlowHtml({ ...flow, edges: [] }, { days: 30 })
    expect(html).toContain('href="#n-m:mD"')
    expect(html).toContain("corrects")
    const text = renderFlowText({ ...flow, edges: [] })
    expect(text).toContain("correction(resolve) keep-new")
    expect(text).toContain("corrects")
  })

  it("feedback write-back carries its timestamp onto the recall hit", () => {
    const storage = makeStorage()
    const p = new Geoplana(storage)
    insertMemory(storage, "mX", "qdrant local mode works well for bench recall")
    episode(storage, "q1", "s1", NOW - 30 * MIN, "qdrant?", "query", [
      { id: "mX", rank: 1, branch: "fts" },
    ])
    p.memories.feedback({ id: "mX", useful: true })
    const flow = storage.sessionFlow({ sessionId: "s1", sinceMs: NOW - 60 * MIN })
    if (flow.mode !== "flow") return
    const recall = flow.nodes.find((n) => n.kind === "recall")
    expect(recall).toBeDefined()
    if (recall?.kind === "recall") {
      expect(recall.hits[0]!.outcome).toBe("useful")
      expect(recall.hits[0]!.feedbackAt).toBeTypeOf("number")
    }
    p.close()
  })
})
