// Q&A-derived memory tests: pair detection, session-scope gating, and
// evidence-driven promotion shared with ai_derived.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { ConfigSchema } from "../src/config.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-qa-derived-"))
})

function makeGeoplana(): Geoplana {
  // qaDerived auto-extraction is opt-in (off by default since 2026-12 noise audit)
  return new Geoplana(
    new SqliteStorage(openMemoryDatabase()),
    ConfigSchema.parse({ capture: { qaDerived: true } }),
  )
}

describe("Q&A-derived memories", () => {
  it("mines a user question + assistant answer into a session-scoped fact", () => {
    const p = makeGeoplana()
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "how does qdrant local mode work?",
      metadata: { role: "user", projectDir: "/repo" },
    })
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "It stores vectors locally without a server, using an embedded engine.",
      metadata: { role: "assistant", projectDir: "/repo" },
    })
    const qa = result!.extracted.find((m) => m.metadata.provenance === "qa_derived")
    expect(qa).toBeDefined()
    expect(qa!.namespace).toBe("session:s1")
    expect(qa!.tags).toContain("auto:qa-derived")
    expect(qa!.content).toContain("Q: how does qdrant local mode work?")
    expect(qa!.content).toContain("embedded engine")
    expect(qa!.metadata.confidence).toBe(0.4)
    p.close()
  })

  it("does not fire without a preceding question", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "It stores vectors locally without a server, using an embedded engine.",
      metadata: { role: "assistant", projectDir: "/repo" },
    })
    expect(result!.extracted.some((m) => m.metadata.provenance === "qa_derived")).toBe(false)
    p.close()
  })

  it("two useful outcomes promote a qa_derived fact to the project scope", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "session:s1",
      type: "fact",
      content: "Q: how does qdrant local mode work?\nA: embedded engine, no server",
      metadata: {
        provenance: "qa_derived",
        confidence: 0.4,
        aiUsefulEvidence: 0,
        projectDir: "/repo",
      },
    })
    const id = saved.memory.id
    p.memories.feedback({ id, useful: true })
    expect(p.memories.get(id)!.namespace).toBe("session:s1")
    p.memories.feedback({ id, useful: true })
    const promoted = p.memories.get(id)!
    expect(promoted.namespace).toBe("project:/repo")
    expect(promoted.metadata.confidence).toBe(0.7)
    p.close()
  })
})
