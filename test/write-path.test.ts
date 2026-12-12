// Write-path optimization tests (2026-12-05): conflict precision,
// near-duplicate auto-supersede, and approval-flow extraction.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { handleEvent } from "../src/hooks/handler.js"
import { createStorage, type Storage } from "../src/storage/index.js"

let dir: string
let storage: Storage
let p: Geoplana

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-writepath-"))
  storage = createStorage(join(dir, "test.db"))
  p = new Geoplana(storage)
})

afterEach(() => {
  p.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("conflict precision", () => {
  it("does not report lexical neighbors as conflicts", () => {
    // the measured failure: topically related but distinct statements were
    // all reported as conflicts, and every resolution was keep-both
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "the project builds with esbuild and publishes to npm",
      importance: 0.7,
    })
    const second = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "the billing service sends renewal reminders every monday",
      importance: 0.7,
    })
    // same namespace+type, some shared vocabulary, but different statements
    expect(second.conflicts).toHaveLength(0)
  })

  it("reports a genuine conflict on a same-slot restatement below the dup bar", () => {
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "the build tool is esbuild for this project",
      importance: 0.7,
    })
    const second = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "the build tool is webpack for this project",
      importance: 0.7,
    })
    expect(second.conflicts.length).toBeGreaterThan(0)
  })

  it("auto-supersedes a near-duplicate restatement instead of reporting", () => {
    const first = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "the audit log ships in the next release before publishing",
      importance: 0.7,
    }).memory
    const second = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "the audit log ships in the next release before publishing to npm",
      importance: 0.7,
    })
    // not a conflict: the richer restatement replaces the thin one
    expect(second.conflicts).toHaveLength(0)
    const old = storage.getMemory(first.id)
    expect(old?.supersededBy).toBe(second.memory.id)
    // self-correction counter fires
    expect(storage.metricsSince(Date.now() - 60_000, "save:supersedes").length).toBeGreaterThan(0)
  })

  it("exact-duplicate merge still wins over conflict detection", () => {
    const first = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "an exact duplicate statement",
      importance: 0.5,
    })
    const second = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "an exact duplicate statement",
      importance: 0.5,
    })
    expect(second.merged).toBe(true)
    expect(second.memory.id).toBe(first.memory.id)
  })

  it("never reports non-slot types (compaction snapshots are noise, not conflicts)", () => {
    p.memories.save({
      namespace: "global",
      type: "context",
      content:
        "Compaction snapshot (session s1, ~1041 tokens). Full transcript archived in episode e1.",
      importance: 0.7,
    })
    const second = p.memories.save({
      namespace: "global",
      type: "context",
      content:
        "Compaction snapshot (session s1, ~1053 tokens). Full transcript archived in episode e2.",
      importance: 0.7,
    })
    expect(second.conflicts).toHaveLength(0)
  })

  it("near-dup auto-supersede applies to slot types only", () => {
    const first = p.memories.save({
      namespace: "global",
      type: "context",
      content: "session state: the wizard is on step 3 of the deploy flow",
      importance: 0.7,
    })
    const second = p.memories.save({
      namespace: "global",
      type: "context",
      content: "session state: the wizard is on step 3 of the deploy flow now",
      importance: 0.7,
    })
    expect(second.conflicts).toHaveLength(0)
    // context restatements are observations, not slot claims: kept side by side
    expect(storage.getMemory(first.memory.id)?.supersededBy).toBeNull()
    expect(storage.getMemory(second.memory.id)?.supersededBy).toBeNull()
  })
})

describe("approval-flow extraction", () => {
  it("extracts a decision from a terse user approval of an assistant proposal", () => {
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: "D:/workspace/repo",
      messages: [
        {
          role: "assistant",
          text: "建议把日志采集改成批量异步写入，这样不会拖慢请求链路。",
        },
        { role: "user", text: "好" },
      ],
    })
    const decisions = p.memories.list({ types: ["decision"] })
    const approval = decisions.find((m) => m.tags.includes("auto:approval"))
    expect(approval).toBeDefined()
    expect(approval!.content).toContain("user approved the proposal")
    expect(approval!.content).toContain("日志采集")
    // per-extractor counter records the new extractor firing
    expect(
      storage.metricsSince(Date.now() - 60_000, "extract:approvalExtractor").length,
    ).toBeGreaterThan(0)
  })

  it("does not extract when there is no assistant proposal to pair with", () => {
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      messages: [
        { role: "user", text: "这个怎么改" },
        { role: "user", text: "好" },
      ],
    })
    const decisions = p.memories.list({ types: ["decision"] })
    expect(decisions.find((m) => m.tags.includes("auto:approval"))).toBeUndefined()
  })

  it("does not treat a substantive user message as an approval", () => {
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      messages: [
        { role: "assistant", text: "我建议用方案 A" },
        { role: "user", text: "好，但是要注意发布顺序不能变" },
      ],
    })
    const decisions = p.memories.list({ types: ["decision"] })
    expect(decisions.find((m) => m.tags.includes("auto:approval"))).toBeUndefined()
  })
})
