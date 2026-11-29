import { describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

const PROJECT = "D:\\workspace\\repo"

describe("scope routing", () => {
  it("writes a complete decision into the project scope", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: { projectDir: PROJECT },
    })!
    const decision = result.extracted.find((m) => m.type === "decision")!
    expect(decision.namespace).toBe("project:D:/workspace/repo")
  })

  it("keeps a fragment decision in the session scope", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 改为复制 |",
      metadata: { projectDir: PROJECT },
    })!
    const decision = result.extracted.find((m) => m.type === "decision")!
    expect(decision.namespace).toBe("session:s1")
  })

  it("writes a complete preference into the project scope", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 请始终使用单引号，不要用双引号",
      metadata: { projectDir: PROJECT },
    })!
    const preference = result.extracted.find((m) => m.type === "preference")!
    expect(preference.namespace).toBe("project:D:/workspace/repo")
  })

  it("keeps activity logs in the session scope", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "tool_event",
      content: 'tool:bash {"command":"npm run build"}',
      metadata: { projectDir: PROJECT, tool: "bash", command: "npm run build" },
    })!
    const command = result.extracted.find((m) => m.tags.includes("auto:command"))!
    expect(command.namespace).toBe("session:s1")
  })

  it("stays in the session scope when the project is unknown", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: {},
    })!
    const decision = result.extracted.find((m) => m.type === "decision")!
    expect(decision.namespace).toBe("session:s1")
  })

  it("makes a decision of one session visible to the next session of the project", () => {
    const p = makeGeoplana()
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: { projectDir: PROJECT },
    })
    // a later session of the same project reads the shared scope
    const hits = p.search.search({
      query: "Valkey Memcached",
      namespaces: ["global", "project:D:/workspace/repo", "session:s2"],
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.namespace).toBe("project:D:/workspace/repo")
  })
})

describe("error extraction", () => {
  it("drops code excerpts that merely mention an error", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content:
        "assistant: ErrorAction SilentlyContinue\nRemove-Item foo -Force -ErrorAction SilentlyContinue",
      metadata: { projectDir: PROJECT },
    })!
    expect(result.extracted.filter((m) => m.type === "error")).toHaveLength(0)
  })

  it("keeps a real tool failure", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "tool_event",
      content: 'tool:bash {"command":"npm run build"}',
      metadata: { projectDir: PROJECT, tool: "bash", error: "build failed with exit code 1" },
    })!
    const error = result.extracted.find((m) => m.type === "error")!
    expect(error.content).toContain("build failed")
    expect(error.namespace).toBe("session:s1")
  })
})
