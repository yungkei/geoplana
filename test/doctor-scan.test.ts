import { describe, expect, it } from "vitest"
import { scanMemories } from "../src/core/doctor-scan.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

const CLEAN =
  "always run the full test gate before pushing, no exceptions, this is the release rule"

describe("doctor --scan", () => {
  it("reports nothing for a clean store", () => {
    const p = makeGeoplana()
    p.memories.save({ namespace: "project:D:/workspace/repo", type: "decision", content: CLEAN })
    const report = scanMemories(p.storage)
    expect(report.scanned).toBe(1)
    expect(report.findings).toHaveLength(0)
    expect(Object.values(report.byIssue).every((n) => n === 0)).toBe(true)
  })

  it("flags each noise pattern it exists to catch", () => {
    const p = makeGeoplana()
    // fragment: too short to state anything on its own
    p.memories.save({ namespace: "session:s1", type: "decision", content: "改为复制 |" })
    // pointer: the episode archive already holds the transcript
    p.memories.save({
      namespace: "session:s1",
      type: "context",
      content:
        "Compaction snapshot (session s1, ~654 tokens). Full transcript archived in episode ep-x.",
    })
    // expired: validUntil already passed (hidden at recall, still stored)
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content:
        "这个决定带有明确的截止时间，日期一过就不再作为有效依据，用于验证过期扫描能够把它标记出来",
      metadata: { validUntil: Date.now() - 1000 },
    })
    // time-point: an absolute date in the content, a claim to re-verify
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "MCP registry 的分发决定记录于 2026-11-30，当时决定暂缓一切发布动作",
    })
    // commit-hash: a bare git hash a history rewrite may have orphaned
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "the recall fix shipped in commit 6dea071 before the history was rewritten",
    })

    const report = scanMemories(p.storage)
    expect(report.scanned).toBe(5)
    expect(report.byIssue.fragment).toBe(1)
    expect(report.byIssue.pointer).toBe(1)
    expect(report.byIssue.expired).toBe(1)
    expect(report.byIssue["time-point"]).toBe(1)
    expect(report.byIssue["commit-hash"]).toBe(1)
  })

  it("does not flag an annotated hash reference", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content:
        "the recall fix shipped in commit 4a888b4; originally cited as 6dea071, a hash that no longer exists after the history rewrite",
    })
    const report = scanMemories(p.storage)
    expect(report.byIssue["commit-hash"]).toBe(0)
  })

  it("flags a shared memory whose source episode recorded no user voice", () => {
    const p = makeGeoplana()
    p.storage.insertEpisode({
      id: "ep-norole",
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: CLEAN,
      metadata: {},
      contentHash: "h-norole",
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    })
    p.memories.save({
      namespace: "project:D:/workspace/repo",
      type: "decision",
      content: CLEAN,
      sourceEpisodeId: "ep-norole",
    })
    const report = scanMemories(p.storage)
    expect(report.byIssue["no-role"]).toBe(1)
    // it is also not a complete statement? it is - only no-role fires
    expect(report.byIssue["statement-issue"]).toBe(0)
  })

  it("flags shared fragments as statement issues", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "project:D:/workspace/repo",
      type: "decision",
      content: "改为复制 |",
    })
    const report = scanMemories(p.storage)
    expect(report.byIssue["statement-issue"]).toBe(1)
    expect(report.byIssue.fragment).toBe(1)
  })

  it("flags both members of an un-superseded duplicate pair", () => {
    const p = makeGeoplana()
    const first = p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: CLEAN,
    }).memory
    // bypass the save-path merge to simulate a historical duplicate row
    p.storage.insertMemory({
      ...first,
      id: "dup-second",
      createdAt: first.createdAt + 1,
      updatedAt: first.updatedAt + 1,
    })
    const report = scanMemories(p.storage)
    expect(report.byIssue.duplicate).toBe(2)
  })
})
