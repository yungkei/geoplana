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

  it("archives tool events but does not mine them into memories", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "tool_event",
      content: 'tool:edit {"filePath":"src/index.ts"}',
      metadata: { tool: "edit", files: ["src/index.ts"], command: "npm test" },
    })!
    // the activity log stays in the episode archive, losslessly
    expect(result.extracted).toHaveLength(0)
    const episodes = p.storage.listEpisodes({ sessionId: "s1" })
    expect(episodes.some((e) => e.content.includes("src/index.ts"))).toBe(true)
    // and the memory layer stays clean: the tool event is not a memory
    expect(p.memories.list({ namespaces: ["session:s1"] })).toHaveLength(0)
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

  it("extracts preferences from messages (zh + en)", () => {
    const p = makeGeoplana()
    const zh = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: 请始终使用单引号，不要用双引号",
      metadata: {},
    })!
    const zhPrefs = zh.extracted.filter((m) => m.type === "preference")
    expect(zhPrefs.length).toBeGreaterThan(0)
    expect(zhPrefs[0]!.content).toContain("单引号")

    const en = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "user: always run the full test gate before pushing",
      metadata: {},
    })!
    const enPrefs = en.extracted.filter((m) => m.type === "preference")
    expect(enPrefs.length).toBeGreaterThan(0)
    expect(enPrefs[0]!.content).toContain("always run the full test gate")
  })

  it("keeps every run of a command in the episode archive, none in memory", () => {
    const p = makeGeoplana()
    const run = (command: string) =>
      p.capture.capture({
        namespace: "session:s1",
        kind: "tool_event",
        content: `tool:bash {"command":"${command}"}`,
        sessionId: "s1",
        metadata: { tool: "bash", command },
      })!
    run('node "/sandbox/run-9f3a2c1b.mjs"')
    run('node "/sandbox/run-7d4e8f2a.mjs"')
    run("npm run build")
    // no memory is mined from an activity log
    expect(p.memories.list({ namespaces: ["session:s1"] })).toHaveLength(0)
    // the raw variants stay losslessly in the episode archive
    const episodes = p.storage.listEpisodes({ sessionId: "s1" })
    expect(episodes.some((e) => e.content.includes("run-9f3a2c1b"))).toBe(true)
    expect(episodes.some((e) => e.content.includes("run-7d4e8f2a"))).toBe(true)
  })
})
