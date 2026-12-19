import { describe, expect, it } from "vitest"
import { isExpired, validUntilOf } from "../src/core/expiry.js"
import { Geoplana } from "../src/core/geoplana.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

function makeGeoplana(): Geoplana {
  return new Geoplana(new SqliteStorage(openMemoryDatabase()))
}

const NS = "project:D:/workspace/repo"
const DECISION = "我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单"

describe("validUntil parsing", () => {
  it("accepts epoch milliseconds and ISO dates", () => {
    expect(validUntilOf({ validUntil: 1_700_000_000_000 })).toBe(1_700_000_000_000)
    expect(validUntilOf({ validUntil: "2026-01-01" })).toBe(Date.parse("2026-01-01"))
  })

  it("returns null for missing or unusable values", () => {
    expect(validUntilOf({})).toBeNull()
    expect(validUntilOf({ validUntil: "soon" })).toBeNull()
    expect(validUntilOf({ validUntil: Number.NaN })).toBeNull()
    expect(validUntilOf({ validUntil: null })).toBeNull()
  })
})

describe("isExpired", () => {
  it("fires only once the deadline has passed", () => {
    const p = makeGeoplana()
    const past = p.memories.save({
      namespace: NS,
      type: "decision",
      content: DECISION,
      metadata: { validUntil: Date.now() - 1000 },
    }).memory
    const future = p.memories.save({
      namespace: NS,
      type: "decision",
      content: "另一个决定，用于对照组",
      metadata: { validUntil: Date.now() + 86_400_000 },
    }).memory
    const none = p.memories.save({
      namespace: NS,
      type: "decision",
      content: "第三个决定，没有截止时间",
    }).memory
    expect(isExpired(past)).toBe(true)
    expect(isExpired(future)).toBe(false)
    expect(isExpired(none)).toBe(false)
  })
})

describe("expiry at recall", () => {
  it("skips a memory whose deadline passed", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: NS,
      type: "decision",
      content: DECISION,
      metadata: { validUntil: Date.now() - 1000 },
    })
    const hits = p.search.search({ query: "Valkey Memcached", namespaces: [NS] })
    expect(hits).toHaveLength(0)
    expect(p.storage.metricsSince(0, "recall:expired").length).toBeGreaterThan(0)
  })

  it("surfaces a memory whose deadline is in the future", () => {
    const p = makeGeoplana()
    p.memories.save({
      namespace: NS,
      type: "decision",
      content: DECISION,
      metadata: { validUntil: Date.now() + 86_400_000 },
    })
    const hits = p.search.search({ query: "Valkey Memcached", namespaces: [NS] })
    expect(hits.length).toBeGreaterThan(0)
  })

  it("keeps an expired memory out of the session-start bundle, pinned or not", () => {
    const p = makeGeoplana()
    const saved = p.memories.save({
      namespace: "global",
      type: "instruction",
      content: "always run the full test gate before pushing",
      pinned: true,
      metadata: { validUntil: Date.now() - 1000 },
    }).memory
    const bundle = p.context.build({ namespaces: ["global"], maxItems: 20 })
    expect(bundle.items).toHaveLength(0)
    // expiry hides, never deletes: an explicit fetch still returns it
    expect(p.memories.get(saved.id)?.id).toBe(saved.id)
  })
})
