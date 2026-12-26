// UMP Phase 0 read/write anti-pollution tests:
// channel separation, abstention floor, implicit credit cooldown and
// recovery, pinned exemption, and background context anchors.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { ConfigSchema } from "../src/config.js"
import { Geoplana } from "../src/core/geoplana.js"
import {
  applyRecallPolicy,
  buildContextualQuery,
  isCreditCooling,
  isCreditExempt,
  needsContextualQuery,
} from "../src/core/recall-policy.js"
import { handleEvent } from "../src/hooks/handler.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { SearchHit } from "../src/types.js"

const PROJECT = "D:/workspace/repo"
const PROJECT_NS = `project:${PROJECT}`

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-recall-policy-"))
})

let clock = 1_760_000_000_000

beforeEach(() => {
  clock = 1_760_000_000_000
  vi.spyOn(Date, "now").mockImplementation(() => {
    clock += 10
    return clock
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

function makeGeoplana(recallOverrides: Record<string, unknown> = {}): Geoplana {
  const config = ConfigSchema.parse({ recall: recallOverrides })
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), config)
}

function recall(p: Geoplana, userText: string, sessionId = "s1") {
  return handleEvent(p, "recall", { sessionId, projectDir: PROJECT, userText })
}

function runTurn(p: Geoplana, messages: Array<{ role: string; text: string }>, sessionId = "s1") {
  return handleEvent(p, "turn-end", { sessionId, projectDir: PROJECT, messages })
}

describe("UMP read protocol: channel separation and abstention", () => {
  it("caps the rule channel and lets context use unused rule budget", () => {
    const p = makeGeoplana({ limit: 3, ruleBudget: 1, implicitCredit: false })
    for (const content of [
      "always check rolling releases status before deploy",
      "never skip rolling releases approval gate",
    ]) {
      p.memories.save({ namespace: "global", type: "instruction", content, importance: 0.8 })
    }
    for (const content of [
      "rolling releases decision: blue-green canary traffic split",
      "rolling releases rollback runbook uses Helm",
    ]) {
      p.memories.save({ namespace: PROJECT_NS, type: "decision", content, importance: 0.8 })
    }
    const result = recall(p, "how do rolling releases work?")
    const ids = [...(result.text ?? "").matchAll(/\(id: ([^)]+)\)/g)].map((m) => m[1])
    const types = ids.map((id) => p.memories.get(id!)!.type)
    expect(result.json?.hits).toBeLessThanOrEqual(3)
    expect(types.filter((t) => t === "instruction").length).toBeLessThanOrEqual(1)
    expect(types.filter((t) => t === "decision").length).toBeGreaterThanOrEqual(1)
    p.close()
  })

  it("never injects capture-order context-ring neighbours on their own", () => {
    const p = makeGeoplana({ limit: 3, implicitCredit: false })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "Qdrant vector index uses cosine distance for embeddings",
      importance: 0.8,
    })
    // adjacent in capture order, unrelated to the query - ctx ring bait
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "invoice billing webhook retries every monday morning",
      importance: 0.9,
    })
    const result = recall(p, "Qdrant vector index distance")
    expect(result.text).toContain("Qdrant")
    expect(result.text).not.toContain("invoice billing")
    p.close()
  })

  it("abstains cleanly (zero injection is a valid outcome)", () => {
    const p = makeGeoplana({ implicitCredit: false })
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "Valkey cache is used for session tokens",
      importance: 0.8,
    })
    const result = recall(p, "unrelated gardening watering schedule")
    expect(result.text).toBeUndefined()
    expect(result.json).toEqual({ hits: 0, intent: result.json?.intent })
    p.close()
  })
})

describe("UMP implicit credit: ignored injections cool down and recover", () => {
  it("cools a repeatedly ignored memory without deleting it, then recovers", () => {
    const p = makeGeoplana({
      limit: 3,
      ignoreWindowTurns: 1,
      cooldownInjections: 2,
      cooldownTurns: 3,
    })
    const saved = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存架构选用 ZephyrVault 隔离存储",
      importance: 0.7,
    }).memory
    const originalUpdatedAt = saved.updatedAt

    // two ignored windows (each: inject -> user moves on without use)
    for (let cycle = 0; cycle < 2; cycle++) {
      const r = recall(p, "ZephyrVault 缓存架构")
      expect(r.json?.hits).toBe(1)
      runTurn(p, [
        { role: "user", text: "换个话题，聊聊前端打包体积" },
        { role: "assistant", text: "打包产物体积主要来自图标资源。" },
      ])
      const mem = p.memories.get(saved.id)!
      // bookkeeping never refreshes updated_at (would feed recency loop)
      expect(mem.updatedAt).toBe(originalUpdatedAt)
      if (cycle === 0) expect(isCreditCooling(mem)).toBe(false)
    }
    expect(isCreditCooling(p.memories.get(saved.id)!)).toBe(true)
    expect(p.storage.metricsSince(0, "recall:implicit:cooldown")).toHaveLength(1)

    // suppressed for exactly cooldownTurns recall cycles
    for (let i = 0; i < 3; i++) {
      expect(recall(p, "ZephyrVault 缓存架构").json?.hits).toBe(0)
    }
    // then eligible again - never deleted, content untouched
    const back = recall(p, "ZephyrVault 缓存架构")
    expect(back.json?.hits).toBe(1)
    expect(p.memories.get(saved.id)!.content).toBe(saved.content)
    p.close()
  })

  it("credits a memory the assistant actually used instead of penalizing it", () => {
    const p = makeGeoplana({
      limit: 3,
      ignoreWindowTurns: 1,
      cooldownInjections: 1,
      cooldownTurns: 5,
    })
    const saved = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存层继续沿用 ValkeyZephyr 客户端池",
      importance: 0.7,
    }).memory
    expect(recall(p, "ValkeyZephyr 缓存层").json?.hits).toBe(1)
    runTurn(p, [
      { role: "user", text: "刚才那个缓存客户端池还要不要保留？" },
      { role: "assistant", text: "保留，继续用 ValkeyZephyr 客户端池，不需要换。" },
    ])
    const mem = p.memories.get(saved.id)!
    expect(isCreditCooling(mem)).toBe(false)
    expect(p.storage.metricsSince(0, "recall:implicit:used").length).toBeGreaterThanOrEqual(1)
    // implicit usage NEVER promotes scope on its own
    expect(p.memories.get(saved.id)!.namespace).toBe(PROJECT_NS)
    p.close()
  })

  it("does not advance ignore windows on tool-only turn-end calls", () => {
    const p = makeGeoplana({
      limit: 3,
      ignoreWindowTurns: 1,
      cooldownInjections: 1,
      cooldownTurns: 5,
    })
    const saved = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "构建参数统一使用 WebpackBuildFlag 配置",
      importance: 0.7,
    }).memory
    expect(recall(p, "WebpackBuildFlag 构建参数").json?.hits).toBe(1)
    // PostToolUse style turn-end: no user/assistant message at all
    for (let i = 0; i < 5; i++) {
      handleEvent(p, "turn-end", {
        sessionId: "s1",
        projectDir: PROJECT,
        messages: [],
        toolEvents: [{ tool: "bash", command: "ls" }],
      })
    }
    expect(isCreditCooling(p.memories.get(saved.id)!)).toBe(false)
    p.close()
  })

  it("never cools pinned rules and recovers on explicit useful feedback", () => {
    const p = makeGeoplana({
      limit: 3,
      ignoreWindowTurns: 1,
      cooldownInjections: 1,
      cooldownTurns: 5,
    })
    const pinned = p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "Always use JSONFormatRule for API payloads",
      importance: 0.9,
      pinned: true,
    }).memory
    for (let i = 0; i < 3; i++) {
      recall(p, "JSONFormatRule API payloads")
      runTurn(p, [
        { role: "user", text: "换个无关话题" },
        { role: "assistant", text: "好的。" },
      ])
    }
    expect(isCreditCooling(p.memories.get(pinned.id)!)).toBe(false)

    const normal = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "暂时采用 TempCacheLayout 目录布局",
      importance: 0.6,
    }).memory
    p.storage.mergeMemoryMetadata(normal.id, {
      recallCredit: { coolingRemaining: 10, ignoredStreak: 0 },
    })
    expect(isCreditCooling(p.memories.get(normal.id)!)).toBe(true)
    p.memories.feedback({ id: normal.id, useful: true })
    expect(isCreditCooling(p.memories.get(normal.id)!)).toBe(false)
    p.close()
  })
})

describe("Phase 0 background context anchor on write", () => {
  it("attaches neighbouring conversation background without polluting the statement", () => {
    const p = makeGeoplana()
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [
        { role: "user", text: "我们在讨论本地缓存选型，对比 Valkey 和 Memcached 的运维成本" },
      ],
    })
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: PROJECT,
      messages: [{ role: "user", text: "我们决定缓存层使用 Valkey 作为默认方案" }],
    })
    const decision = p.memories
      .list({ namespaces: [PROJECT_NS], types: ["decision"] })
      .find((m) => m.content.includes("Valkey"))!
    const evidence = decision.metadata.contextEvidence as string | undefined
    expect(evidence).toBeDefined()
    expect(evidence).toContain("对比 Valkey 和 Memcached")
    expect(evidence!.length).toBeLessThanOrEqual(400)
    // the statement itself stays clean and self-contained
    expect(decision.content).not.toContain("运维成本")
    p.close()
  })
})

describe("v0.2 P0 regression guards", () => {
  it("never cools non-pinned preference rules that are obeyed silently", () => {
    const p = makeGeoplana({
      limit: 3,
      ignoreWindowTurns: 1,
      cooldownInjections: 1,
      cooldownTurns: 20,
    })
    const rule = p.memories.save({
      namespace: PROJECT_NS,
      type: "preference",
      content: "Commits must avoid PhaseLabelPrefix markers in subjects",
      importance: 0.85,
      pinned: false, // user rule saved without pin - still a standing rule
    }).memory
    expect(isCreditExempt(rule)).toBe(true)

    // Repeatedly recalled, never echoed verbatim by assistant: for a rule,
    // being obeyed is not being echoed.
    for (let i = 0; i < 5; i++) {
      const r = recall(p, "PhaseLabelPrefix rule for commits")
      expect(r.text).toContain(rule.id)
      runTurn(p, [
        { role: "user", text: `第 ${i} 次问别的：今天天气怎么样` },
        { role: "assistant", text: "今天天气晴朗。" },
      ])
      expect(isCreditCooling(p.memories.get(rule.id)!)).toBe(false)
    }
    p.close()
  })

  it("abstains from two weak one-token hits even when their relative scores are close", () => {
    const p = makeGeoplana({ minCoverage: 0.2 })
    const a = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "quarterly review meeting notes about office catering",
      importance: 0.6,
    }).memory
    const b = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "annual review schedule for gym membership",
      importance: 0.6,
    }).memory
    const query = "quantum gravity tensor lattice review symposium" // 6 content words
    const hit = (m: typeof a, score: number): SearchHit => ({
      layer: "memory",
      id: m.id,
      score,
      snippet: m.content,
      memory: m,
      branch: "fts",
      expansionOnly: false,
    })
    // relative ratio 0.9/1.0 would pass any relative floor; coverage 1/6 < 0.2 fails
    const selected = applyRecallPolicy(p.storage, [hit(a, 0.01), hit(b, 0.009)], {
      config: p.config.recall,
      limit: 3,
      sessionId: "s1",
      query,
    })
    expect(selected).toHaveLength(0)
    p.close()
  })
})

describe("UMP context fields and hard applicability gate", () => {
  it("stores context fields under metadata.umpContext and skips rejected memories at injection", () => {
    const p = makeGeoplana({ implicitCredit: false })
    const rejected = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存引擎弃用 ZephyrCache 改用别的方案",
      context: { state: "rejected", target: "缓存引擎", polarity: "negate" },
      importance: 0.9,
    }).memory
    expect(rejected.metadata.umpContext).toMatchObject({
      state: "rejected",
      target: "缓存引擎",
      polarity: "negate",
    })
    const r = recall(p, "ZephyrCache 缓存引擎弃用")
    expect(r.text ?? "").not.toContain(rejected.id)
    p.close()
  })

  it("tags explicit user decisions accepted and AI-derived claims proposed, promoted on evidence", () => {
    const p = makeGeoplana()
    runTurn(p, [
      { role: "user", text: "我们决定缓存层使用 ZephyrCache 作为默认方案" },
      { role: "assistant", text: "好的，我会按 ZephyrCache 实施。" },
      { role: "user", text: "构建工具采用 TurboBuildOrchestrator 统一编排" },
    ])
    const decisions = p.memories.list({ types: ["decision"] })
    const userDec = decisions.find((m) => m.content.includes("ZephyrCache"))!
    expect((userDec.metadata.umpContext as { state?: string })?.state).toBe("accepted")

    // assistant-derived decision candidate starts proposed in session (opt-in extractor)
    const pLocal = new Geoplana(
      new SqliteStorage(openMemoryDatabase()),
      ConfigSchema.parse({ capture: { aiDerived: true } }),
    )
    handleEvent(pLocal, "turn-end", {
      sessionId: "s2",
      projectDir: PROJECT,
      messages: [{ role: "assistant", text: "我们决定测试环境统一使用 TestSuiteRunner 执行套件" }],
    })
    const aiInLocal = pLocal.memories
      .list({ types: ["decision"] })
      .find((m) => m.content.includes("TestSuiteRunner"))!
    expect(aiInLocal.namespace).toBe("session:s2")
    expect((aiInLocal.metadata.umpContext as { state?: string })?.state).toBe("proposed")
    pLocal.close()

    // test feedback promotion on a proposed row in p
    const aiDec = p.memories.save({
      namespace: "session:s2",
      type: "decision",
      content: "测试环境方案 TestSuiteRunner 编排执行",
      metadata: {
        provenance: "ai_derived",
        confidence: 0.4,
        aiUsefulEvidence: 0,
        projectDir: PROJECT,
      },
    }).memory
    p.storage.mergeMemoryMetadata(aiDec.id, { umpContext: { state: "proposed" } })

    // two useful outcomes earn shared scope AND flip state to accepted
    p.memories.feedback({ id: aiDec.id, useful: true })
    expect(p.memories.get(aiDec.id)!.namespace).toBe("session:s2")
    p.memories.feedback({ id: aiDec.id, useful: true })
    const promoted = p.memories.get(aiDec.id)!
    expect(promoted.namespace).toBe(PROJECT_NS)
    expect((promoted.metadata.umpContext as { state?: string })?.state).toBe("accepted")
    p.close()
  })

  it("shows applies context label on injection while keeping the id handle", () => {
    const p = makeGeoplana({ implicitCredit: false })
    const saved = p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "本地缓存默认采用 HelixCache 实现",
      context: { appliesWhen: "本地 8G 内存单机环境", target: "缓存引擎" },
    }).memory
    const r = recall(p, "HelixCache 本地缓存默认")
    expect(r.text).toContain("(id: " + saved.id + ")")
    expect(r.text).toContain("[applies: 本地 8G 内存单机环境]")
    p.close()
  })
})

describe("Step 1: contextualized retrieval for deictic prompts (no topic stickiness)", () => {
  it("resolves anaphoric '那个方案' queries using recent session entities", () => {
    const p = makeGeoplana({ limit: 3 })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存引擎选型采用 ZephyrCache 作为默认引擎",
      importance: 0.8,
    })
    runTurn(p, [{ role: "user", text: "我们在对比 ZephyrCache 缓存引擎的内存开销" }])
    const { searchText, evidenceTokens } = buildContextualQuery(
      p.storage,
      "s1",
      "那个方案具体是什么",
      p.config.recall,
    )
    expect(searchText).toContain("zephyrcache")
    expect(evidenceTokens.some((t) => t.includes("zephyrcache"))).toBe(true)

    const r = recall(p, "那个方案具体是什么")
    expect(r.text).toContain("ZephyrCache")
    p.close()
  })

  it("never drags old context terms into an explicit new-topic query", () => {
    const p = makeGeoplana({ limit: 3 })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "缓存引擎选型采用 ZephyrCache 作为默认引擎",
      importance: 0.9,
    })
    p.memories.save({
      namespace: PROJECT_NS,
      type: "decision",
      content: "Docker volume prune command removes unused volumes",
      importance: 0.8,
    })
    runTurn(p, [{ role: "user", text: "我们前面一直在聊 ZephyrCache 缓存引擎" }])

    const { searchText, evidenceTokens } = buildContextualQuery(
      p.storage,
      "s1",
      "Docker volume prune command",
      p.config.recall,
    )
    expect(searchText).toBe("Docker volume prune command")
    expect(evidenceTokens.some((t) => t.toLowerCase().includes("zephyrcache"))).toBe(false)

    const r = recall(p, "Docker volume prune command")
    expect(r.text).toContain("Docker volume")
    expect(r.text).not.toContain("ZephyrCache")
    p.close()
  })

  it("does not mistake an English relative pronoun 'that' for anaphora", () => {
    const cfg = ConfigSchema.parse({}).recall
    expect(needsContextualQuery("unrelated topic that matches nothing in the store", cfg)).toBe(
      false,
    )
    expect(needsContextualQuery("那个方案具体是什么", cfg)).toBe(true)
    expect(needsContextualQuery("change that one", cfg)).toBe(true)
  })
})
