import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { exportAll, importFrom } from "../src/core/transfer.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-transfer-"))
  process.env.GEOPLANA_HOME = dir
})

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("export / import", () => {
  it("round-trips memories and episodes via .gz file", async () => {
    const src = makeGeoplana()
    src.memories.save({ namespace: "global", type: "decision", content: "使用缓存加速响应" })
    src.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 讨论一下缓存方案",
      metadata: {},
      extract: false,
    })
    const path = join(dir, "backup.jsonl.gz")
    const exported = await exportAll(src.storage, path)
    expect(exported.memories).toBe(1)
    expect(exported.episodes).toBe(1)

    const dst = makeGeoplana()
    const imported = await importFrom(dst.storage, path)
    expect(imported.memories).toBe(1)
    expect(imported.episodes).toBe(1)
    expect(imported.skipped).toBe(0)
    // content survives, searchable
    const hits = dst.search.search({ query: "缓存", includeEpisodes: false })
    expect(hits.length).toBeGreaterThan(0)
    const ep = dst.storage.listEpisodes({ sessionId: "s1" })
    expect(ep).toHaveLength(1)
  })

  it("import skips existing ids (never overwrites)", async () => {
    const src = makeGeoplana()
    src.memories.save({ namespace: "global", type: "fact", content: "一条事实" })
    const path = join(dir, "b2.jsonl.gz")
    await exportAll(src.storage, path)

    const dst = makeGeoplana()
    await importFrom(dst.storage, path)
    const second = await importFrom(dst.storage, path)
    expect(second.memories).toBe(0)
    expect(second.skipped).toBe(1)
  })

  it("dry-run import reports the counts but writes nothing", async () => {
    const src = makeGeoplana()
    src.memories.save({ namespace: "global", type: "fact", content: "一条待导入的事实" })
    const path = join(dir, "dry.jsonl.gz")
    await exportAll(src.storage, path)

    const dst = makeGeoplana()
    const preview = await importFrom(dst.storage, path, { dryRun: true })
    expect(preview.memories).toBe(1)
    expect(preview.skipped).toBe(0)
    // the preview must not have inserted anything
    expect(dst.storage.listMemories({ limit: 10 })).toHaveLength(0)

    // the real import still works afterwards
    const imported = await importFrom(dst.storage, path)
    expect(imported.memories).toBe(1)
  })

  it("layer filter exports only one layer", async () => {
    const src = makeGeoplana()
    src.memories.save({ namespace: "global", type: "fact", content: "一条事实" })
    src.capture.capture({
      namespace: "session:s1",
      kind: "note",
      content: "一条笔记",
      metadata: {},
      extract: false,
    })
    const path = join(dir, "mem-only.jsonl.gz")
    const result = await exportAll(src.storage, path, "memories")
    expect(result.memories).toBe(1)
    expect(result.episodes).toBe(0)
  })

  it("rejects newer format versions", async () => {
    const src = makeGeoplana()
    src.memories.save({ namespace: "global", type: "fact", content: "一条事实" })
    const path = join(dir, "v999.jsonl")
    await exportAll(src.storage, path, "memories")
    // forge a newer formatVersion
    const { readFileSync, writeFileSync } = await import("node:fs")
    const lines = readFileSync(path, "utf8").split("\n")
    lines[0] = JSON.stringify({ format: "geoplana-backup", formatVersion: 999 })
    writeFileSync(path, lines.join("\n"))
    await expect(importFrom(makeGeoplana().storage, path)).rejects.toThrow(/formatVersion 999/)
  })
})
