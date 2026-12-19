// Multi-turn conversation tests: cross-payload approval, explicit user
// corrections, bounded anaphora resolution, and unresolved conflict surfacing.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { handleEvent } from "../src/hooks/handler.js"
import { createStorage, type Storage } from "../src/storage/index.js"

const PROJECT = "D:/workspace/repo"
const PROJECT_NS = `project:${PROJECT}`

let dir: string
let storage: Storage
let p: Geoplana

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-multiturn-"))
  storage = createStorage(join(dir, "test.db"))
  p = new Geoplana(storage)
})

afterEach(() => {
  p.close()
  rmSync(dir, { recursive: true, force: true })
})

function turn(messages: Array<{ role?: string; text?: string }>, sessionId = "s1") {
  return handleEvent(p, "turn-end", { sessionId, projectDir: PROJECT, messages })
}

function projectDecisions(includeSuperseded = false) {
  return p.memories.list({
    namespaces: [PROJECT_NS],
    types: ["decision"],
    includeSuperseded,
    limit: 20,
  })
}

describe("multi-turn approval", () => {
  it("pairs an approval with a proposal captured by an earlier hook call", () => {
    turn([{ role: "assistant", text: "发布流程改为 tag 触发 GitHub Actions 自动 npm publish" }])
    turn([{ role: "user", text: "好" }])
    const approvals = projectDecisions().filter((m) => m.tags.includes("auto:approval"))
    expect(approvals).toHaveLength(1)
    expect(approvals[0]!.content).toContain("tag 触发 GitHub Actions")
    expect(approvals[0]!.content).not.toContain("assistant:")
  })

  it("does not cross an intervening user turn to find a proposal", () => {
    turn([{ role: "assistant", text: "发布流程改为 tag 触发 GitHub Actions 自动 npm publish" }])
    turn([{ role: "user", text: "为什么？" }])
    turn([{ role: "user", text: "好" }])
    const approvals = p.memories
      .list({ namespaces: [PROJECT_NS, "session:s1"], includeSuperseded: true })
      .filter((m) => m.tags.includes("auto:approval"))
    expect(approvals).toHaveLength(0)
  })
})

describe("multi-turn corrections", () => {
  it("supersedes the old decision after an explicit user correction", () => {
    turn([{ role: "user", text: "我们决定缓存层使用 Valkey 作为默认方案" }])
    const old = projectDecisions()[0]!
    turn([
      { role: "user", text: "之前用 Valkey 的决定作废，缓存层现在改用 Memcached 作为默认方案" },
    ])
    const active = projectDecisions()
    expect(active).toHaveLength(1)
    expect(active[0]!.content).toContain("Memcached")
    expect(p.memories.get(old.id)!.supersededBy).toBe(active[0]!.id)

    const recalled = handleEvent(p, "recall", {
      sessionId: "s2",
      projectDir: PROJECT,
      userText: "缓存层默认方案是什么？",
    })
    expect(recalled.text).toContain("Memcached")
    expect(recalled.text).not.toContain("Valkey")
  })

  it("resolves a bounded pronoun reference and preserves the raw episode", () => {
    turn([{ role: "user", text: "我们决定缓存层使用 Valkey 作为默认方案" }])
    const old = projectDecisions()[0]!
    turn([{ role: "user", text: "把那个方案改为 Memcached" }])
    const active = projectDecisions()
    expect(active).toHaveLength(1)
    expect(active[0]!.content).toBe("缓存层改为 Memcached")
    expect(active[0]!.metadata.contextFromMemoryId).toBe(old.id)
    expect(p.memories.get(old.id)!.supersededBy).toBe(active[0]!.id)
    // Context enriches extraction only; the lossless archive keeps the words.
    const episodes = storage.listEpisodes({ sessionId: "s1", kind: "message", limit: 10 })
    expect(episodes.some((e) => e.content === "user: 把那个方案改为 Memcached")).toBe(true)
  })

  it("surfaces an ordinary contradiction without silently replacing it", () => {
    turn([{ role: "user", text: "我们决定缓存层使用 Valkey 作为默认方案" }])
    const old = projectDecisions()[0]!
    const result = turn([{ role: "user", text: "我们决定缓存层使用 Memcached 作为默认方案" }])
    const conflicts = result.json?.conflicts as
      | Array<{ memoryId: string; candidates: Array<{ id: string }> }>
      | undefined
    expect(conflicts).toBeDefined()
    expect(conflicts![0]!.candidates.some((candidate) => candidate.id === old.id)).toBe(true)
    expect(projectDecisions()).toHaveLength(2)
    expect(p.memories.get(old.id)!.supersededBy).toBeNull()
  })
})
