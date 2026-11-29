import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { COMPACTION_TEMPLATE, normalizeClaudePayload, readTranscript } from "../src/hooks/events.js"
import { handleEvent } from "../src/hooks/handler.js"
import { parseOpencodeGeneration } from "../src/hooks/install.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "geoplana-hooks-"))
  process.env.GEOPLANA_HOME = home
})

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

describe("universal hook handler", () => {
  it("session-start returns the context bundle", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "接口返回统一使用 JSON 格式",
      pinned: true,
      importance: 0.9,
    })
    const result = handleEvent(p, "session-start", {
      sessionId: "s1",
      projectDir: "/repo",
    })
    expect(result.text).toContain("geoplana-memory")
    expect(result.text).toContain("JSON")
  })

  it("recall captures the user message and returns relevant memories", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey 而非 Memcached",
      importance: 0.8,
    })
    const result = handleEvent(p, "recall", {
      sessionId: "s1",
      userText: "缓存方案确定的方案是什么来着？",
    })
    expect(result.text).toContain("geoplana-recall")
    // user message itself was archived as an episode
    const episodes = p.storage.listEpisodes({ sessionId: "s1" })
    expect(episodes.some((e) => e.content.includes("缓存方案"))).toBe(true)
  })

  it("recall stays silent for short text without matches", () => {
    const p = makeGeoplana()
    const result = handleEvent(p, "recall", {
      sessionId: "s1",
      userText: "缓存方案相关讨论",
    })
    expect(result.text).toBeUndefined()
    expect(result.json).toEqual({ hits: 0, intent: "lookup" })
  })

  it("turn-end captures messages and tool events", () => {
    const p = makeGeoplana()
    const result = handleEvent(p, "turn-end", {
      sessionId: "s2",
      messages: [
        { role: "user", text: "请修复构建脚本" },
        { role: "assistant", text: "已修复，问题是缺少依赖" },
      ],
      toolEvents: [
        { tool: "edit", files: ["build.ts"] },
        { tool: "bash", command: "npm run build" },
      ],
    })
    expect(result.json?.captured).toBe(4)
    const episodes = p.storage.listEpisodes({ sessionId: "s2" })
    expect(episodes).toHaveLength(4)
    // structured extraction: files + commands become memories
    const memories = p.memories.list({ namespaces: ["session:s2"] })
    expect(memories.some((m) => m.content.includes("build.ts"))).toBe(true)
    expect(memories.some((m) => m.content.includes("npm run build"))).toBe(true)
  })

  it("pre-compact archives the transcript and returns the template", () => {
    const p = makeGeoplana()
    const transcript = "## user\n做个记忆系统\n\n## assistant\n好的，开始设计"
    const result = handleEvent(p, "pre-compact", {
      sessionId: "s3",
      transcript,
    })
    expect(result.text).toBe(COMPACTION_TEMPLATE)
    const episodes = p.storage.listEpisodes({
      sessionId: "s3",
      kind: "compaction_snapshot",
    })
    expect(episodes).toHaveLength(1)
    expect(episodes[0]!.content).toBe(transcript)
  })

  it("session-end writes a note episode", () => {
    const p = makeGeoplana()
    const result = handleEvent(p, "session-end", { sessionId: "s4" })
    expect(result.json?.noted).toBe(true)
    const episodes = p.storage.listEpisodes({ sessionId: "s4", kind: "note" })
    expect(episodes).toHaveLength(1)
  })
})

describe("claude code payload normalization", () => {
  it("maps claude field names", () => {
    const payload = normalizeClaudePayload("turn-end", {
      session_id: "abc",
      cwd: "/work",
      tool_name: "Bash",
      tool_input: { command: "npm test" },
      tool_response: { exit_code: 0 },
    })
    expect(payload.sessionId).toBe("abc")
    expect(payload.projectDir).toBe("/work")
    expect(payload.toolEvents![0]!.command).toBe("npm test")
  })

  it("maps file edits and errors from tool events", () => {
    const payload = normalizeClaudePayload("turn-end", {
      tool_name: "Edit",
      tool_input: { file_path: "src/a.ts" },
      tool_response: { error: "write failed" },
    })
    expect(payload.toolEvents![0]!.files).toEqual(["src/a.ts"])
    expect(payload.toolEvents![0]!.error).toBe("write failed")
  })

  it("maps UserPromptSubmit prompt for recall", () => {
    const payload = normalizeClaudePayload("recall", {
      session_id: "abc",
      prompt: "之前定的技术方案是什么？",
    })
    expect(payload.userText).toContain("技术方案")
    expect(payload.messages![0]!.role).toBe("user")
  })

  it("reads a JSONL transcript file for PreCompact", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-transcript-"))
    const path = join(dir, "transcript.jsonl")
    writeFileSync(
      path,
      [
        JSON.stringify({ message: { role: "user", content: "你好" } }),
        JSON.stringify({
          message: {
            role: "assistant",
            content: [{ type: "text", text: "你好，有什么可以帮你？" }],
          },
        }),
        "not json",
      ].join("\n"),
    )
    const text = readTranscript(path)
    expect(text).toContain("## user\n你好")
    expect(text).toContain("## assistant\n你好，有什么可以帮你？")

    const payload = normalizeClaudePayload("pre-compact", {
      session_id: "abc",
      transcript_path: path,
    })
    expect(payload.transcriptPath).toBe(path)
  })
})

describe("opencode generation detection", () => {
  it("parses V1 bare semver output", () => {
    expect(parseOpencodeGeneration("1.16.2")).toEqual({ generation: "V1", version: "1.16.2" })
  })

  it("parses V2 branded output", () => {
    expect(parseOpencodeGeneration("opencode v2.4.2")).toEqual({
      generation: "V2",
      version: "2.4.2",
    })
  })

  it("returns null for unparseable output", () => {
    expect(parseOpencodeGeneration("not a version")).toBeNull()
  })
})
