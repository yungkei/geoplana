// Regression tests from the 2026-12-26 real-store noise audit:
// default opt-out of aiDerived/qaDerived, synthetic/harness exclusion,
// one-pair-per-question QA, status-report approval guards, and implicit
// credit on the session-start bundle surface (where real injection happens).
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { ConfigSchema } from "../src/config.js"
import { isStatusReportProposal, isStructuralApproval } from "../src/core/extractors.js"
import { Geoplana } from "../src/core/geoplana.js"
import { handleEvent } from "../src/hooks/handler.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

const PROJECT = "D:/workspace/repo"
const PROJECT_NS = `project:${PROJECT}`

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-noise-gate-"))
})

function makeGeoplana(overrides: Record<string, unknown> = {}): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), ConfigSchema.parse(overrides))
}

describe("A. default source tightening", () => {
  it("aiDerived and qaDerived do not run by default but episodes are still archived", () => {
    const p = makeGeoplana()
    const r1 = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "assistant: 决定改用 ZephyrNoiseSource 方案",
      metadata: { role: "assistant", projectDir: PROJECT },
    })!
    expect(r1.extracted.some((m) => m.metadata.provenance === "ai_derived")).toBe(false)

    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: 这个组件怎么挂载？",
      metadata: { role: "user", projectDir: PROJECT },
    })
    const r2 = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "assistant: 通过扩展插槽注册后由宿主挂载组件实例。",
      metadata: { role: "assistant", projectDir: PROJECT },
    })!
    expect(r2.extracted.some((m) => m.metadata.provenance === "qa_derived")).toBe(false)
    expect(p.storage.listEpisodes({ sessionId: "s1", kind: "message" }).length).toBe(3)
    p.close()
  })

  it("status-report markdown summaries and oversized texts are never approval proposals", () => {
    expect(isStatusReportProposal("## ✅ 已完成：全部验证通过\n| 项 | 结果 |")).toBe(true)
    expect(isStatusReportProposal("全部完成。以下是交付清单：")).toBe(true)
    expect(isStatusReportProposal("建议把发布流程改成 tag 触发自动发布")).toBe(false)

    const p = makeGeoplana()
    // 1. same-payload status report + "好"
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [
        {
          role: "assistant",
          text: "## ✅ 已完成：全部验证通过\n| 项 | 结果 |\n|---|---|\n| A | OK |",
        },
        { role: "user", text: "好" },
      ],
    })
    // 2. cross-payload status report then next call "好"
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [{ role: "assistant", text: "全部完成。总结：本轮修改了三个文件并清理了卡片" }],
    })
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [{ role: "user", text: "好" }],
    })
    // 3. oversized proposal (>600 chars) never sliced mid-sentence
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [
        {
          role: "assistant",
          text: `建议把缓存层改为 ZephyrCache 并优化本地部署结构，具体细节如下${"补充说明".repeat(200)}`,
        },
        { role: "user", text: "好" },
      ],
    })
    const approvals = p.memories
      .list({ namespaces: [PROJECT_NS, "session:s1"] })
      .filter((m) => m.tags.includes("auto:approval"))
    expect(approvals).toHaveLength(0)

    // 4. legitimate single-sentence proposal + distinct wordlist confirmation still works
    // ("好" already used above and would hash-dedup the episode in this session)
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [
        { role: "assistant", text: "建议把发布流程改成 tag 触发 GitHub Actions 自动 npm publish" },
        { role: "user", text: "可以" },
      ],
    })
    const afterGood = p.memories
      .list({ namespaces: [PROJECT_NS] })
      .filter((m) => m.tags.includes("auto:approval"))
    expect(afterGood).toHaveLength(1)
    p.close()
  })

  it("structural approval rejects terse questions and topic-shift commands without question marks", () => {
    for (const bad of ["为什么", "什么", "换个话题", "看看", "再试一次", "截图", "下一个"]) {
      expect(isStructuralApproval(bad)).toBe(false)
    }
    expect(isStructuralApproval("就这么定了")).toBe(true)
  })
})

describe("B. synthetic role, harness envelopes and one-pair-per-question QA", () => {
  it("synthetic roles and <background-result> envelopes are never user voice", () => {
    const p = makeGeoplana({ capture: { qaDerived: true, aiDerived: true } })
    // synthetic shell completion notification containing a '?' in URL
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content:
        'synthetic: <background-result kind="shell" state="completed" command="curl http://localhost:9334/?dev=1">',
      metadata: { role: "synthetic", projectDir: PROJECT },
    })
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "assistant: 服务已启动完成，可以开始截图验证界面效果了。",
      metadata: { role: "assistant", projectDir: PROJECT },
    })
    // even if host mislabels wrapper as role user, envelope check blocks it
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: <system-reminder>请始终遵循安全规则？</system-reminder>",
      metadata: { role: "user", projectDir: PROJECT },
    })
    const all = p.memories.list({ namespaces: ["session:s1", PROJECT_NS], includeSuperseded: true })
    expect(all.some((m) => m.metadata.provenance === "qa_derived")).toBe(false)
    expect(all.some((m) => m.tags.includes("auto:preference"))).toBe(false)
    expect(all.some((m) => m.tags.includes("auto:decision"))).toBe(false)
    p.close()
  })

  it("one user question produces at most one QA memory across multiple assistant messages", () => {
    const p = makeGeoplana({ capture: { qaDerived: true } })
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "user: How does local vector storage work?",
      metadata: { role: "user", projectDir: PROJECT },
    })
    for (const answer of [
      "First it embeds the text into vectors locally on disk.",
      "Then the query engine searches nearest neighbours in memory.",
      "Finally results are merged back into the response stream.",
    ]) {
      p.capture.capture({
        namespace: "session:s1",
        sessionId: "s1",
        kind: "message",
        content: `assistant: ${answer}`,
        metadata: { role: "assistant", projectDir: PROJECT },
      })
    }
    const qas = p.memories
      .list({ namespaces: ["session:s1"] })
      .filter((m) => m.metadata.provenance === "qa_derived")
    expect(qas).toHaveLength(1)
    expect(qas[0]!.content.startsWith("Q: How does local vector storage work?")).toBe(true)
    expect(qas[0]!.content).not.toContain("Q: user:")
    p.close()
  })
})

describe("C. session-start context surface quality gate and implicit credit", () => {
  it("excludes status-report approvals and non-accepted auto items while keeping manual decisions", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "user approved the proposal: ## ✅ 交付清单（14个文件）全部完成验证",
      tags: ["auto:approval"],
      importance: 0.65,
    })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "决定临时试用 DraftOnlyIdea 方案但尚未拍板确定",
      tags: ["auto:decision"],
      context: { state: "proposed" },
      importance: 0.7,
    })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "决定彻底放弃 ObsoleteZephyr 旧路线方案",
      context: { state: "rejected" },
      importance: 0.9,
    })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "构建发布统一使用 GitHub Actions 打 tag 自动发布",
      importance: 0.7,
    })
    const bundle = p.context.build({ namespaces: [PROJECT_NS], sessionId: "s-c", maxItems: 20 })
    expect(bundle.text).not.toContain("交付清单")
    expect(bundle.text).not.toContain("DraftOnlyIdea")
    expect(bundle.text).not.toContain("ObsoleteZephyr")
    expect(bundle.text).toContain("GitHub Actions")
    p.close()
  })

  it("session-start bundle injections enter credit windows and cool via turn-end without hook recall", () => {
    const p = makeGeoplana({
      recall: { ignoreWindowTurns: 1, cooldownInjections: 1, cooldownTurns: 5 },
    })
    const saved = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "决定构建工具统一采用 ZephyrBuildEngine 编排执行流程",
      tags: ["auto:decision"],
      context: { state: "accepted" },
      importance: 0.75,
    }).memory

    // bundle injects it once -> opens a credit window
    const b1 = p.context.build({ namespaces: [PROJECT_NS], sessionId: "s-c", maxItems: 20 })
    expect(b1.text).toContain("ZephyrBuildEngine")
    expect(p.storage.metricsSince(0, "recall:implicit:injected").length).toBe(1)

    // user moves on via turn-end (hook recall NEVER runs in this test)
    handleEvent(p, "turn-end", {
      sessionId: "s-c",
      projectDir: PROJECT,
      messages: [
        { role: "user", text: "换个话题，说说数据库索引怎么建" },
        { role: "assistant", text: "按查询列建普通 B 树索引即可。" },
      ],
    })

    expect(p.storage.metricsSince(0, "recall:implicit:ignored").length).toBe(1)
    expect(p.storage.metricsSince(0, "recall:implicit:cooldown").length).toBe(1)
    const b2 = p.context.build({ namespaces: [PROJECT_NS], sessionId: "s-c", maxItems: 20 })
    expect(b2.text ?? "").not.toContain("ZephyrBuildEngine")
    // still stored, never deleted
    expect(p.memories.get(saved.id)).not.toBeNull()
    p.close()
  })
})
