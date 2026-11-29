import { describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("CaptureService", () => {
  it("archives episodes losslessly and dedupes by hash", () => {
    const p = makeGeoplana()
    const a = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: 请把打包工具换成 rollup",
      sessionId: "s1",
      metadata: {},
    })!
    const b = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: 请把打包工具换成 rollup",
      sessionId: "s1",
      metadata: {},
    })!
    expect(a.deduplicated).toBe(false)
    expect(b.deduplicated).toBe(true)
    expect(b.episode.id).toBe(a.episode.id)
  })

  it("extracts decisions from messages deterministically", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: 我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单",
      metadata: {},
    })!
    const decisions = result.extracted.filter((m) => m.type === "decision")
    expect(decisions.length).toBeGreaterThan(0)
    expect(decisions[0]!.content).toContain("Valkey")
    expect(decisions[0]!.sourceEpisodeId).toBe(result.episode.id)
  })

  it("extracts file changes and commands from tool events", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      kind: "tool_event",
      content: 'tool:edit {"filePath":"src/index.ts"}',
      metadata: { tool: "edit", files: ["src/index.ts"], command: "npm test" },
    })!
    const types = result.extracted.map((m) => m.tags[0])
    expect(types).toContain("auto:files")
    expect(types).toContain("auto:command")
  })

  it("indexes compaction snapshots as context memories", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "compaction_snapshot",
      content: "## user\n...\n## assistant\n...",
      metadata: { tokens: 120000 },
    })!
    const ctx = result.extracted.find((m) => m.type === "context")
    expect(ctx).toBeDefined()
    expect(ctx!.content).toContain("120000")
  })

  it("drops fully private content entirely", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "<private>api_key=secret</private>",
      metadata: {},
    })!
    expect(result.episode.content).toBe("")
    expect(result.extracted).toHaveLength(0)
  })

  it("strips private segments but keeps the rest", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "公开内容 <private>秘密</private> 继续公开",
      metadata: {},
    })!
    expect(result.episode.content).not.toContain("秘密")
    expect(result.episode.content).toContain("公开内容")
  })
})
