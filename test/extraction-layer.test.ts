// Extraction-layer tests (docs/SELF-TUNING.md §11): structural approval
// signals (1.2.1) and feedback-driven extractor suspension (1.2.1).
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  DEFAULT_EXTRACTORS,
  EXTRACTOR_NAMES,
  isStructuralApproval,
  SUSPENSION,
} from "../src/core/extractors.js"
import { Geoplana } from "../src/core/geoplana.js"
import { suspendedExtractors } from "../src/core/params.js"
import { handleEvent } from "../src/hooks/handler.js"
import { createStorage, type Storage } from "../src/storage/index.js"
import type { Memory } from "../src/types.js"

let dir: string
let storage: Storage
let p: Geoplana

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-extraction-"))
  storage = createStorage(join(dir, "test.db"))
  p = new Geoplana(storage)
})

afterEach(() => {
  p.close()
  rmSync(dir, { recursive: true, force: true })
})

function approvals(): Memory[] {
  return p.memories.list({ types: ["decision"] }).filter((m) => m.tags.includes("auto:approval"))
}

function turnEnd(assistant: string, reply: string): void {
  handleEvent(p, "turn-end", {
    sessionId: "s1",
    projectDir: "D:/workspace/repo",
    messages: [
      { role: "assistant", text: assistant },
      { role: "user", text: reply },
    ],
  })
}

describe("structural approval signals", () => {
  it("pairs a short trigger-less reply with the assistant proposal", () => {
    turnEnd("建议把发布流程改成先打 tag 再发 npm。", "就这么定了")
    const approval = approvals()[0]
    expect(approval).toBeDefined()
    // the structural path tags itself so the two paths stay separable
    expect(approval!.metadata.approvalSource).toBe("structural")
    expect(approval!.content).toContain("先打 tag")
  })

  it("keeps the word-list path and tags it separately", () => {
    turnEnd("建议把日志采集改成批量异步写入。", "好")
    const approval = approvals()[0]
    expect(approval).toBeDefined()
    expect(approval!.metadata.approvalSource).toBe("wordlist")
  })

  it("rejects questions, objections, hesitations, own-trigger and long replies", () => {
    // each reply alone would look approvable by length; the guards decide
    const rejected = [
      "这样行吗？", // asks a question - a new utterance
      "行，不过", // objects - a new utterance
      "等等", // hesitates, does not approve
      "改用Redis吧", // carries its own decision trigger
      "又报错了", // carries its own error trigger
      "我觉得这个提议真的挺好的呀", // 13 chars: substantive by length
    ]
    for (const reply of rejected) {
      turnEnd(`proposal under test: ${reply}`, reply)
    }
    expect(approvals()).toHaveLength(0)
  })

  it("exposes the guards as a pure predicate", () => {
    expect(isStructuralApproval("就这么定了")).toBe(true)
    expect(isStructuralApproval("这样行吗？")).toBe(false)
    expect(isStructuralApproval("")).toBe(false)
    expect(isStructuralApproval("x".repeat(13))).toBe(false)
  })
})

describe("feedback-driven extractor suspension", () => {
  const mkAuto = (tag: string, content: string): Memory =>
    p.memories.save({
      namespace: "global",
      type: "decision",
      content,
      tags: [tag],
      importance: 0.7,
    }).memory

  const captureDecision = (content: string): void => {
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content,
      metadata: { role: "user" },
      extract: true,
    })
  }

  it("suspends after the useless threshold with zero useful outcomes", () => {
    const m = mkAuto("auto:decision", "decisions recorded by the decision extractor")
    for (let i = 0; i < SUSPENSION.threshold; i++) {
      p.memories.feedback({ id: m.id, useful: false })
    }
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(true)

    // capture skips the suspended extractor and records the suppression
    captureDecision("user: 决定使用方案B作为默认实现")
    expect(
      storage.metricsSince(Date.now() - 60_000, "extract:decisionExtractor:suspended").length,
    ).toBeGreaterThan(0)
    const autoDecisions = p.memories
      .list({ types: ["decision"] })
      .filter((x) => x.tags.includes("auto:decision"))
    expect(autoDecisions).toHaveLength(1) // only the fixture, nothing extracted

    // the quality report shows the suspension and the counters behind it
    const report = p.retention.qualityReport(30)
    expect(report.extraction.suspended).toContain("decisionExtractor")
    expect(report.extraction.outcomes.decisionExtractor).toEqual({
      useful: 0,
      useless: SUSPENSION.threshold,
    })
  })

  it("a useful outcome un-suspends the extractor", () => {
    const m = mkAuto("auto:decision", "a decision the extractor produced")
    for (let i = 0; i < SUSPENSION.threshold; i++) {
      p.memories.feedback({ id: m.id, useful: false })
    }
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(true)

    p.memories.feedback({ id: m.id, useful: true })
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(false)

    captureDecision("user: 决定切换到灰度发布策略")
    const autoDecisions = p.memories
      .list({ types: ["decision"] })
      .filter((x) => x.tags.includes("auto:decision"))
    expect(autoDecisions).toHaveLength(2) // extraction runs again
    expect(p.retention.qualityReport(30).extraction.suspended).toHaveLength(0)
  })

  it("stays active below the threshold", () => {
    const m = mkAuto("auto:decision", "one more decision fixture")
    for (let i = 0; i < SUSPENSION.threshold - 1; i++) {
      p.memories.feedback({ id: m.id, useful: false })
    }
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(false)
  })

  it("one useful outcome blocks suspension even at the useless threshold", () => {
    const m = mkAuto("auto:decision", "a partly useful decision fixture")
    p.memories.feedback({ id: m.id, useful: true })
    for (let i = 0; i < SUSPENSION.threshold; i++) {
      p.memories.feedback({ id: m.id, useful: false })
    }
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(false)
  })

  it("suspension is per-extractor", () => {
    const m = mkAuto("auto:decision", "decision fixture for per-extractor scope")
    for (let i = 0; i < SUSPENSION.threshold; i++) {
      p.memories.feedback({ id: m.id, useful: false })
    }
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(true)

    // the preference extractor is untouched and still extracts
    captureDecision("user: 始终使用英文写注释")
    const autoPreferences = p.memories
      .list({ types: ["preference"] })
      .filter((x) => x.tags.includes("auto:preference"))
    expect(autoPreferences.length).toBeGreaterThan(0)
  })

  it("autotune reset restores suspended extractors", () => {
    const m = mkAuto("auto:decision", "decision fixture before the reset")
    for (let i = 0; i < SUSPENSION.threshold; i++) {
      p.memories.feedback({ id: m.id, useful: false })
    }
    expect(suspendedExtractors(storage).has("decisionExtractor")).toBe(true)
    p.optimizer.reset()
    expect(suspendedExtractors(storage).size).toBe(0)
  })

  it("keeps EXTRACTOR_NAMES in sync with DEFAULT_EXTRACTORS", () => {
    expect(DEFAULT_EXTRACTORS.map((e) => e.name)).toEqual([...EXTRACTOR_NAMES])
  })
})
