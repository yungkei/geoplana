import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { ConfigSchema } from "../src/config.js"
import { Geoplana } from "../src/core/geoplana.js"
import { classifyIntent } from "../src/core/intent.js"
import { handleEvent } from "../src/hooks/handler.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

let home: string

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "geoplana-intent-"))
  process.env.GEOPLANA_HOME = home
})

function makeGeoplana(config?: ReturnType<typeof ConfigSchema.parse>): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()), config)
}

describe("recall intent classification", () => {
  it("classifies decision questions", () => {
    const profile = classifyIntent("why did we choose rolling releases for the web service")
    expect(profile.intent).toBe("decision")
    expect(profile.boostTypes).toContain("decision")
  })

  it("classifies procedure questions", () => {
    const profile = classifyIntent("how do I set up the local development environment")
    expect(profile.intent).toBe("procedure")
    expect(profile.boostTypes).toContain("instruction")
  })

  it("classifies error questions with precedence over decision", () => {
    const profile = classifyIntent("why did the nightly sync fail with an error")
    expect(profile.intent).toBe("error")
    expect(profile.boostTypes).toContain("error")
  })

  it("classifies status questions", () => {
    const profile = classifyIntent("continue where we left off, what is the next step")
    expect(profile.intent).toBe("status")
    expect(profile.boostTypes).toContain("context")
  })

  it("classifies preference questions", () => {
    const profile = classifyIntent("always prefer two-space indentation in config files")
    expect(profile.intent).toBe("preference")
    expect(profile.boostTypes).toContain("preference")
  })

  it("classifies Chinese queries", () => {
    expect(classifyIntent("这个错误怎么解决").intent).toBe("error")
    expect(classifyIntent("如何配置超时时间").intent).toBe("procedure")
    expect(classifyIntent("我们为什么选择这个方案").intent).toBe("decision")
  })

  it("falls back to a neutral lookup", () => {
    const profile = classifyIntent("summarize the current pull request review")
    expect(profile.intent).toBe("lookup")
    expect(profile.boostTypes).toBeUndefined()
  })
})

describe("intent boost in search", () => {
  it("boosts matching memory types without filtering others out", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "web service rolling releases strategy documented in the deploy guide",
      importance: 0.5,
    })
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "rolling releases strategy chosen for the web service last quarter",
      importance: 0.5,
    })
    const plain = p.search.search({ query: "rolling releases web service", limit: 5 })
    expect(plain.length).toBe(2)

    const boosted = p.search.search({
      query: "rolling releases web service",
      limit: 5,
      boostTypes: ["decision"],
    })
    expect(boosted[0]?.memory?.type).toBe("decision")
    // soft boost: the other memory still shows up
    expect(boosted.some((h) => h.memory?.type === "fact")).toBe(true)
  })
})

describe("recall handler intent wiring", () => {
  it("reports the classified intent in the hook result", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "deployment pipeline uses rolling releases for the web service",
      importance: 0.8,
    })
    const result = handleEvent(p, "recall", {
      sessionId: "s1",
      userText: "why did we choose rolling releases for the web service?",
    })
    expect(result.text).toContain("geoplana-recall")
    expect(result.json?.intent).toBe("decision")
    expect(result.json?.hits).toBeGreaterThan(0)
  })

  it("respects the configured recall limit", () => {
    const config = ConfigSchema.parse({ recall: { intent: true, limit: 1 } })
    const p = makeGeoplana(config)
    for (const content of [
      "rolling releases strategy for the web service",
      "web service rolling releases runbook",
      "rolling releases rollback steps for the web service",
    ]) {
      p.memories.save({ namespace: "global", type: "fact", content, importance: 0.5 })
    }
    const result = handleEvent(p, "recall", {
      sessionId: "s2",
      userText: "how should rolling releases work for the web service",
    })
    expect(result.json?.hits).toBe(1)
    expect(result.json?.intent).toBe("procedure")
  })

  it("keeps intent labeling when intent boost is disabled", () => {
    const config = ConfigSchema.parse({ recall: { intent: false, limit: 3 } })
    const p = makeGeoplana(config)
    p.memories.save({
      namespace: "global",
      type: "decision",
      content: "web service deployed with rolling releases",
      importance: 0.6,
    })
    const result = handleEvent(p, "recall", {
      sessionId: "s3",
      userText: "why did we choose rolling releases",
    })
    expect(result.json?.intent).toBe("decision")
    expect(result.json?.hits).toBe(1)
  })
})
