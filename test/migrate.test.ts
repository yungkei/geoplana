import { describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

const PROJECT = "D:\\workspace\\repo"

describe("scope migration", () => {
  it("promotes a complete decision into the project scope", () => {
    const p = makeGeoplana()
    // captured before the routing rules existed: a session-scoped memory and
    // an episode that records the project
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
    })

    const report = p.migrate.run({ dryRun: true })
    expect(report.promoted).toHaveLength(1)
    expect(report.promoted[0]!.to).toBe("project:D:/workspace/repo")
    // dry run changes nothing
    expect(
      p.memories.list({ namespaces: ["session:s1"] }).filter((m) => m.type === "decision"),
    ).toHaveLength(1)

    const applied = p.migrate.run()
    expect(applied.promoted).toHaveLength(1)
    expect(p.memories.list({ namespaces: ["session:s1"] })).toHaveLength(0)
    expect(
      p.memories
        .list({ namespaces: ["project:D:/workspace/repo"] })
        .filter((m) => m.type === "decision"),
    ).toHaveLength(1)
  })

  it("keeps a fragment in the session scope and says why", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 改为复制 |",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({ namespace: "session:s1", type: "decision", content: "改为复制 |" })

    const report = p.migrate.run()
    expect(report.promoted).toHaveLength(0)
    expect(report.skipped).toHaveLength(1)
    expect(report.skipped[0]!.reason).toBe("too-short")
    expect(p.memories.list({ namespaces: ["session:s1"] })).toHaveLength(1)
  })

  it("skips a memory whose session has no project attribution", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "session:s9",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
    })
    const report = p.migrate.run()
    expect(report.promoted).toHaveLength(0)
    expect(report.skipped[0]!.reason).toBe("no-project-attribution")
  })

  it("does not promote a memory whose source episode recorded no role", () => {
    const p = makeGeoplana()
    // captured before roles existed: no metadata.role and no content prefix
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      sourceEpisodeId: "ep1",
    })
    const report = p.migrate.run()
    expect(report.promoted).toHaveLength(0)
    expect(report.skipped[0]!.reason).toBe("no-role")
    expect(p.memories.list({ namespaces: ["session:s1"] })).toHaveLength(1)
  })

  it("normalizes a project namespace with backslashes", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "project:D:\\workspace\\repo",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
    })
    const report = p.migrate.run()
    expect(report.namespaces).toHaveLength(1)
    expect(report.namespaces[0]!.to).toBe("project:D:/workspace/repo")
    expect(p.memories.list({ namespaces: ["project:D:/workspace/repo"] })).toHaveLength(1)
  })

  it("resolves a legacy slug namespace when the project is known", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: hello",
      metadata: { projectDir: "D:\\workspace\\team\\repo" },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({
      namespace: "project:repo",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
    })
    const report = p.migrate.run()
    expect(report.namespaces[0]!.to).toBe("project:D:/workspace/team/repo")
    expect(p.memories.list({ namespaces: ["project:D:/workspace/team/repo"] })).toHaveLength(1)
  })

  it("merges into an existing memory of the target scope instead of duplicating", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: hello",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    const content = "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单"
    p.memories.save({ namespace: "project:D:/workspace/repo", type: "decision", content })
    p.memories.save({ namespace: "session:s1", type: "decision", content })

    const report = p.migrate.run()
    expect(report.merged).toHaveLength(1)
    expect(report.promoted).toHaveLength(0)
    const active = p.memories.list({ namespaces: ["project:D:/workspace/repo"] })
    expect(active).toHaveLength(1)
  })

  it("is idempotent", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: hello",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
    })
    p.migrate.run()
    const second = p.migrate.run()
    expect(second.promoted).toHaveLength(0)
    expect(second.merged).toHaveLength(0)
  })
})

describe("durable scope metric", () => {
  it("counts only the memories that qualify as locked", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    // qualifies: user voice, complete statement
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      sourceEpisodeId: "ep1",
    })
    // does not qualify: a fragment
    p.memories.save({ namespace: "session:s1", type: "decision", content: "改为复制 |" })

    const stats = p.retention.stats()
    expect(stats.durableScope.shared).toBe(0)
    expect(stats.durableScope.locked).toBe(1)
    expect(stats.durableScope.sessionOnly).toBe(2)
  })

  it("counts shared memories and no backlog once they are promoted", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep1",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: { projectDir: PROJECT },
      contentHash: "h1",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      sourceEpisodeId: "ep1",
    })
    p.migrate.run()
    const stats = p.retention.stats()
    expect(stats.durableScope.shared).toBe(1)
    expect(stats.durableScope.locked).toBe(0)
    expect(stats.durableScope.sessionOnly).toBe(0)
  })
})
