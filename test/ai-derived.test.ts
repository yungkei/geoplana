// AI-derived memory tests: extraction with provenance + confidence,
// session-scope gating, and evidence-driven promotion without any
// approval prompts.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { ConfigSchema } from "../src/config.js"
import { aiDerivedExtractor } from "../src/core/extractors.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Episode } from "../src/types.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-ai-derived-"))
})

function makeGeoplana(): Geoplana {
  // aiDerived auto-extraction is opt-in (off by default since 2026-12 noise audit)
  return new Geoplana(
    new SqliteStorage(openMemoryDatabase()),
    ConfigSchema.parse({ capture: { aiDerived: true } }),
  )
}

function assistantEpisode(content: string): Episode {
  return {
    id: "e-ai-1",
    namespace: "session:s1",
    sessionId: "s1",
    kind: "message",
    content,
    metadata: { role: "assistant", projectDir: "/repo" },
    contentHash: "h-ai-1",
    createdAt: Date.now(),
    compressed: false,
    digest: null,
  }
}

describe("aiDerivedExtractor", () => {
  it("extracts assistant conclusions with provenance and low confidence", () => {
    const candidates = aiDerivedExtractor(
      assistantEpisode("assistant: 采用 Valkey 作为缓存方案以简化部署"),
    )
    expect(candidates).toHaveLength(1)
    expect(candidates[0]!.metadata!.provenance).toBe("ai_derived")
    expect(candidates[0]!.metadata!.confidence).toBe(0.4)
    expect(candidates[0]!.importance).toBe(0.4)
    expect(candidates[0]!.tags).toContain("auto:ai-derived")
  })

  it("does not fire on user voice or on narration without a decision", () => {
    const user = assistantEpisode("user: 采用 Valkey 作为缓存方案")
    // metadata.role wins over the content prefix, so this is user voice
    user.metadata = { ...user.metadata, role: "user" }
    expect(aiDerivedExtractor(user)).toHaveLength(0)
    const narration = assistantEpisode("assistant: 我正在查看代码结构和最近的提交记录")
    expect(aiDerivedExtractor(narration)).toHaveLength(0)
  })

  it("keeps ai_derived memories in session scope even for decision type", () => {
    const p = makeGeoplana()
    const result = p.capture.capture({
      namespace: "session:s1",
      kind: "message",
      content: "assistant: 采用 Valkey 作为缓存方案以简化部署",
      metadata: { role: "assistant", projectDir: "/repo" },
    })
    expect(result).not.toBeNull()
    const aiMemory = result!.extracted.find((m) => m.metadata.provenance === "ai_derived")
    expect(aiMemory).toBeDefined()
    expect(aiMemory!.namespace).toBe("session:s1")
    p.close()
  })

  it("two useful outcomes promote an ai_derived memory to the project scope", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "采用 Valkey 作为缓存方案以简化部署",
      metadata: {
        provenance: "ai_derived",
        confidence: 0.4,
        aiUsefulEvidence: 0,
        projectDir: "/repo",
      },
    })
    const id = saved.memory.id
    p.memories.feedback({ id, useful: true })
    const afterFirst = p.memories.get(id)!
    expect(afterFirst.namespace).toBe("session:s1")
    expect(afterFirst.metadata.confidence).toBeCloseTo(0.5, 6)
    p.memories.feedback({ id, useful: true })
    const afterSecond = p.memories.get(id)!
    expect(afterSecond.namespace).toBe("project:/repo")
    expect(afterSecond.metadata.confidence).toBe(0.7)
    expect(afterSecond.metadata.scope).toBe("project")
    expect(afterSecond.metadata.aiUsefulEvidence).toBe(2)
    p.close()
  })

  it("useless feedback never promotes", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "session:s1",
      type: "decision",
      content: "采用 Memcached 作为缓存方案",
      metadata: {
        provenance: "ai_derived",
        confidence: 0.4,
        aiUsefulEvidence: 0,
        projectDir: "/repo",
      },
    })
    p.memories.feedback({ id: saved.memory.id, useful: false })
    expect(p.memories.get(saved.memory.id)!.namespace).toBe("session:s1")
    p.close()
  })
})
