import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { COMPACTION_TEMPLATE, normalizeClaudePayload, readTranscript } from "../src/hooks/events.js"
import { handleEvent } from "../src/hooks/handler.js"
import { ensureOpencodeMcpEntry, parseOpencodeGeneration } from "../src/hooks/install.js"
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
    const saved = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "缓存方案确定为 Valkey 而非 Memcached",
      importance: 0.8,
    }).memory
    const result = handleEvent(p, "recall", {
      sessionId: "s1",
      userText: "缓存方案确定的方案是什么来着？",
    })
    expect(result.text).toContain("geoplana-recall")
    // the id rides along: without it the agent cannot call memory_feedback
    // on an injected hit, so the query never gets a useful/useless label
    expect(result.text).toContain(`(id: ${saved.id})`)
    // and the label path end to end: feedback credits the recall query that
    // surfaced the memory - the write-back the evidence gate counts
    const feedback = p.memories.feedback({ id: saved.id, useful: true })
    expect(feedback.creditedRank).not.toBeNull()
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
    // tool events are archived, not mined: the memory layer keeps only what
    // the user said
    const memories = p.memories.list({ namespaces: ["session:s2"] })
    expect(memories.some((m) => m.content.includes("build.ts"))).toBe(false)
    expect(memories.some((m) => m.content.includes("npm run build"))).toBe(false)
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
    // no pointer memory row: the episode already holds the full transcript,
    // and a 148-char "archived in episode X" memory just pollutes search
    const memories = p.memories.list({ namespaces: ["session:s3"] })
    expect(memories.some((m) => m.content.includes("Full transcript archived"))).toBe(false)
  })

  it("session-end writes a note episode", () => {
    const p = makeGeoplana()
    const result = handleEvent(p, "session-end", { sessionId: "s4" })
    expect(result.json?.noted).toBe(true)
    const episodes = p.storage.listEpisodes({ sessionId: "s4", kind: "note" })
    expect(episodes).toHaveLength(1)
  })
})

describe("decision deposit (conversation -> shared scope)", () => {
  it("settles user-stated decisions and serves them to a later session", () => {
    const p = makeGeoplana()
    // session 1: the user states two hard rules mid-conversation
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: "/repo",
      messages: [
        { role: "user", text: "我们决定缓存层用 Valkey 而不是 Memcached，这是硬性规定" },
        { role: "assistant", text: "好的，我会按这个方案实施。" },
        { role: "user", text: "构建工具必须使用 tsup，禁止使用 webpack，以后都要这样" },
      ],
    })
    const shared = p.memories
      .list({ namespaces: ["project:/repo"] })
      .filter((m) => m.type === "decision" || m.type === "preference")
    expect(shared.some((m) => m.content.includes("Valkey"))).toBe(true)
    expect(shared.some((m) => m.content.includes("tsup"))).toBe(true)
    // the role gate passed both (explicit user role) and nothing was blocked
    expect(p.storage.metricsSince(0, "promote:shared").length).toBeGreaterThanOrEqual(2)
    expect(p.storage.metricsSince(0, "promote:blocked:role").length).toBe(0)

    // session 2 of the same project reads them back without being asked to
    const bundle = handleEvent(p, "session-start", { sessionId: "s2", projectDir: "/repo" })
    expect(bundle.text).toContain("Valkey")

    const recall = handleEvent(p, "recall", {
      sessionId: "s2",
      projectDir: "/repo",
      userText: "缓存层的硬性规定是什么？",
    })
    expect(recall.text).toContain("Valkey")
    // the recalled id can be fed back: the deposit loop closes
    const hit = shared.find((m) => m.content.includes("Valkey"))!
    expect(recall.text).toContain(`(id: ${hit.id})`)
  })

  it("settles an approval-flow decision from a terse confirmation", () => {
    const p = makeGeoplana()
    // no trigger words in the user's reply - the structural pairing carries it
    handleEvent(p, "turn-end", {
      sessionId: "s1",
      projectDir: "/repo",
      messages: [
        { role: "assistant", text: "发布流程改为 tag 触发 GitHub Actions 自动 npm publish" },
        { role: "user", text: "好" },
      ],
    })
    const shared = p.memories.list({ namespaces: ["project:/repo"] })
    expect(shared.some((m) => m.content.includes("tag 触发 GitHub Actions"))).toBe(true)
  })

  it("keeps decisions from role-less episodes in the session scope (no silent promotion)", () => {
    const p = makeGeoplana()
    // an adapter that reports no role at all: extraction still runs, but
    // the decision cannot seed a shared scope without provenance
    p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "message",
      content: "我们决定缓存层用 Valkey 而不是 Memcached，这是硬性规定",
      metadata: { projectDir: "/repo" },
    })
    const stranded = p.memories
      .list({ namespaces: ["session:s1"] })
      .filter((m) => m.type === "decision")
    expect(stranded.length).toBeGreaterThan(0)
    expect(p.memories.list({ namespaces: ["project:/repo"] })).toHaveLength(0)
    expect(p.storage.metricsSince(0, "promote:blocked:role").length).toBeGreaterThan(0)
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

describe("opencode MCP entry", () => {
  const fingerprint = "1.1.0-testbuild"

  it("registers the MCP server and stamps the build", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    const result = ensureOpencodeMcpEntry({ configPath, fingerprint })
    expect(result.action).toBe("added")
    expect(result.changed).toBe(true)
    const config = JSON.parse(readFileSync(configPath, "utf8"))
    expect(config.mcp.geoplana.type).toBe("local")
    expect(config.mcp.geoplana.command).toEqual(["geoplana", "mcp"])
    expect(config.mcp.geoplana.enabled).toBe(true)
    expect(config.mcp.geoplana.environment.GEOPLANA_BUILD).toBe(fingerprint)
  })

  it("keeps unrelated config keys untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    writeFileSync(
      configPath,
      JSON.stringify({ provider: { acme: { options: {} } }, mcp: { other: { type: "local" } } }),
    )
    ensureOpencodeMcpEntry({ configPath, fingerprint })
    const config = JSON.parse(readFileSync(configPath, "utf8"))
    expect(config.provider).toEqual({ acme: { options: {} } })
    expect(config.mcp.other).toEqual({ type: "local" })
    expect(config.mcp.geoplana.command).toEqual(["geoplana", "mcp"])
  })

  it("is idempotent: a second run with the same build changes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    ensureOpencodeMcpEntry({ configPath, fingerprint })
    const second = ensureOpencodeMcpEntry({ configPath, fingerprint })
    expect(second.action).toBe("unchanged")
    expect(second.changed).toBe(false)
  })

  it("rewrites the stamp when the build changed, so the host restarts the server", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    ensureOpencodeMcpEntry({ configPath, fingerprint })
    const updated = ensureOpencodeMcpEntry({ configPath, fingerprint: "1.2.0-newbuild" })
    expect(updated.action).toBe("stamped")
    expect(updated.changed).toBe(true)
    const config = JSON.parse(readFileSync(configPath, "utf8"))
    expect(config.mcp.geoplana.environment.GEOPLANA_BUILD).toBe("1.2.0-newbuild")
  })

  it("stamps a V2-style entry where it already lives", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    writeFileSync(
      configPath,
      JSON.stringify({
        mcp: { servers: { geoplana: { type: "local", command: ["geoplana", "mcp"] } } },
      }),
    )
    const result = ensureOpencodeMcpEntry({ configPath, fingerprint })
    expect(result.action).toBe("stamped")
    const config = JSON.parse(readFileSync(configPath, "utf8"))
    expect(config.mcp.servers.geoplana.environment.GEOPLANA_BUILD).toBe(fingerprint)
    expect(config.mcp.geoplana).toBeUndefined()
  })

  it("never rewrites a config it cannot parse", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    const original = '{\n  // comment\n  "mcp": {}\n}\n'
    writeFileSync(configPath, original)
    const result = ensureOpencodeMcpEntry({ configPath, fingerprint })
    expect(result.action).toBe("unparsable")
    expect(result.changed).toBe(false)
    expect(readFileSync(configPath, "utf8")).toBe(original)
  })

  it("does not create a competing config when the host uses opencode.jsonc", () => {
    const dir = mkdtempSync(join(tmpdir(), "geoplana-mcp-entry-"))
    const configPath = join(dir, "opencode.json")
    writeFileSync(join(dir, "opencode.jsonc"), "{}\n")
    const result = ensureOpencodeMcpEntry({ configPath, fingerprint })
    expect(result.action).toBe("jsonc")
    expect(result.changed).toBe(false)
    expect(existsSync(configPath)).toBe(false)
  })
})
