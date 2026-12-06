// Recall regression pool.
//
// Every case in this file reproduces a failure that was MEASURED on a real
// store, with synthetic data only - no real store, no real user content.
// The point is that the old bench could not see these failures: it runs on
// synthetic pairs that share vocabulary, so it never exercises a two-character
// Chinese word, a cross-language query, or a pool polluted by activity logs.
//
// Each test states the failure it locks down in its name.
import { describe, expect, it } from "vitest"
import type { Config } from "../src/config.js"
import { expandQuery } from "../src/core/expansion.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(config?: Partial<Config>): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), config as Config | undefined)
}

describe("recall regression pool", () => {
  // Failure 1: the trigram index cannot match a two-character word, so the
  // memory never entered the candidate pool at any pool width.
  it("finds a memory through a two-character Chinese word", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "钩子必须在会话结束时执行",
      importance: 0.7,
    })
    // the query shares exactly two characters with the memory: no trigram of
    // the query appears in the memory, and vice versa
    const hits = p.search.search({
      query: "这个钩子应该什么时候触发",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("钩子必须在会话结束时执行")
  })

  // Failure 2: a Chinese query never reached an English memory - the
  // candidate pool was literally empty.
  it("bridges a Chinese query to an English memory", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "preference",
      content: "Never store secrets or tokens in plain text config files",
      importance: 0.7,
    })
    const hits = p.search.search({
      query: "密钥能不能直接写在配置文件里",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("Never store secrets")
  })

  // Failure 3: the concept table had no vocabulary for the words the real
  // queries used, so the cross-language bridge was luck, not design.
  it("keeps the cross-language concept groups in place", () => {
    const cases: Array<[string, string]> = [
      ["密钥能不能直接写在配置文件里", "secret"],
      ["写脚本的时候能不能直接用绝对路径", "path"],
      ["仓库里能不能放临时文件", "temp"],
      ["这个密钥应该放在哪里", "secret"],
      ["这个分支应该怎么发布", "release"],
    ]
    for (const [query, expected] of cases) {
      const expanded = expandQuery(query)
      expect(expanded.added, `query: ${query}`).toContain(expected)
    }
  })

  // Failure 4: 239 of 320 memories in a real store were the agent's own
  // activity log, and they pushed the real memories out of the results.
  it("keeps activity logs out of the candidate pool", () => {
    const p = makeGeoplana()
    for (let i = 0; i < 40; i++) {
      p.capture.capture({
        namespace: "session:s1",
        sessionId: "s1",
        kind: "tool_event",
        content: `tool:bash {"command":"npm run build --step ${i}"}`,
        metadata: { tool: "bash", command: `npm run build --step ${i}` },
      })
    }
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "决定采用 esbuild 作为构建工具",
      importance: 0.8,
    })
    // the activity log never became a memory in the first place
    expect(p.memories.list({ namespaces: ["session:s1"] })).toHaveLength(0)
    const hits = p.search.search({
      query: "构建工具用哪个",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits[0]!.memory!.content).toContain("决定采用 esbuild")
  })

  // Failure 5: only 决定/改用/采用/选择/改为/换成/不再用 were recognised, so
  // the way people actually state a hard rule produced nothing.
  it("extracts the user's own hard rules", () => {
    const p = makeGeoplana()
    const cases = [
      "user: 必须使用 ESLint，禁止使用 JSHint",
      "user: 统一用 uv 安装依赖",
      "user: 我们用 vitest 作为测试框架",
      "user: 应该使用 structuredClone 而不是 JSON 序列化",
    ]
    for (const content of cases) {
      const result = p.capture.capture({
        namespace: "session:s1",
        sessionId: "s1",
        kind: "message",
        content,
        metadata: {},
      })!
      expect(result.extracted.length, `content: ${content}`).toBeGreaterThan(0)
    }
  })

  // Failure 7: coverage was measured over trigrams, so a long Chinese query
  // diluted every document and the memory that actually answered the
  // question lost to one that matched a single word.
  it("ranks the memory that covers the query above one that matches a word", () => {
    const p = makeGeoplana()
    const answering = p.memories.save({
      namespace: "global",
      type: "decision",
      content: "CLI 命令命名: deploy 是部署命令，publish 保留为兼容别名",
      importance: 0.5,
    }).memory
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "deploy staging now registers the webhook endpoint",
      importance: 0.8,
    })
    const hits = p.search.search({
      query: "部署那条命令应该叫 publish 还是 deploy",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.id).toBe(answering.id)
  })

  // Failure 8: the expansion-only penalty was flat, so a cross-language
  // target corroborated by several bridged forms (图片 + 格式) lost to a
  // distractor that matched one literal token ("format"). Measured on the
  // bilingual bench: cross-language recall@1 0.4 -> 0.6 once the penalty
  // decays with the number of bridged forms the content actually contains.
  it("ranks a well-bridged cross-language target above a one-token distractor", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "图片服务统一返回 WebP 格式，禁止直接下发 PNG 原图",
      importance: 0.5,
    })
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "Metrics are exported in Prometheus format on port 9090",
      importance: 0.5,
    })
    const hits = p.search.search({
      query: "which image format does the service return",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("图片服务统一返回")
    expect(hits[0]!.expansionOnly).toBe(true)
    // the bridge is corroborated: two bridged forms present in the content
    // earns credit back against the flat penalty
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score)
  })

  // Failure 6: the tool event content was mined into memories and then
  // evicted only by age and score - the forgetting curve never applied to
  // an activity log.
  it("evicts activity-log memories regardless of age and score", () => {
    const p = makeGeoplana({ retention: { coldDays: -1 } } as Partial<Config>)
    const episode = p.capture.capture({
      namespace: "session:s1",
      sessionId: "s1",
      kind: "tool_event",
      content: 'tool:bash {"command":"npm run build"}',
      metadata: { tool: "bash", command: "npm run build" },
    })!.episode
    const log = p.memories.save({
      namespace: "session:s1",
      type: "fact",
      content: "Command executed: npm run build",
      importance: 0.3,
      sourceEpisodeId: episode.id,
    }).memory
    const pinned = p.memories.save({
      namespace: "session:s1",
      type: "fact",
      content: "Command executed: npm run build (kept on purpose)",
      importance: 0.3,
      pinned: true,
      sourceEpisodeId: episode.id,
    }).memory

    const report = p.retention.gc()
    expect(report.activityLogsEvicted).toBe(1)
    expect(p.memories.get(log.id)).toBeNull()
    // pinned memories are never evicted
    expect(p.memories.get(pinned.id)).not.toBeNull()
    // the episode archive keeps the record
    expect(p.storage.getEpisode(episode.id)).not.toBeNull()
  })

  // Failure 9: a cross-language target was pinned at the coverage floor
  // while a same-language distractor that matched one incidental token
  // scored higher. The 40-case bilingual corpus measured it: cross-language
  // recall@1 was 0.325 with targets at rank 2-8.
  it("ranks a bridged cross-language target above a one-token distractor", () => {
    const p = makeGeoplana()
    // the target: English, reachable only through the concept table
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "Database backups are restored into a scratch environment every month",
      importance: 0.5,
    })
    // the distractor: same language as the query, one incidental token
    p.memories.save({
      namespace: "global",
      type: "context",
      content: "对象存储备份保留最近 30 天",
      importance: 0.5,
    })
    const hits = p.search.search({
      query: "数据库备份多久恢复验证一次",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("Database backups are restored")
    expect(hits[0]!.expansionOnly).toBe(true)
  })

  // Failure 10: several synonyms of ONE query concept counted as several
  // independent corroborations. An English memory about release cadence
  // matched deploy/release/releases - all synonyms of the single source
  // concept - and outranked the literal Chinese target.
  it("counts corroboration per concept, not per synonym", () => {
    const p = makeGeoplana()
    // the literal target
    p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "发布前先在预发环境跑一遍完整回归，再推送正式标签",
      importance: 0.5,
    })
    // three synonyms of the same concept, nothing else
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "Chose rolling releases for the web service deploy pipeline",
      importance: 0.5,
    })
    const hits = p.search.search({
      query: "发布前需要做什么",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("发布前先在预发环境")
  })

  // Failure 11: a bare number in the content ("at 2 in the morning") made
  // the target look like a literal match, which threw away the bridge
  // credit of the memory that actually answered the query.
  it("does not count a bare number as literal-match evidence", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "The search index rebuilds every night at 2 in the morning",
      importance: 0.5,
    })
    const hits = p.search.search({
      query: "搜索索引凌晨 2 点重建吗",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("The search index rebuilds")
    // the only literal token in common is the number, so the hit is still
    // reached through the concept table
    expect(hits[0]!.expansionOnly).toBe(true)
  })
})
