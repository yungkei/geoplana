// Phase B tests (docs/SELF-TUNING.md §5-6): learned concept pairs mined
// from expansion-rescued outcomes, and importance self-calibration.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { expandQuery } from "../src/core/expansion.js"
import { Geoplana } from "../src/core/geoplana.js"
import { createStorage, type Storage } from "../src/storage/index.js"

let dir: string
let storage: Storage
let p: Geoplana

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "geoplana-learned-"))
  storage = createStorage(join(dir, "test.db"))
  p = new Geoplana(storage)
})

afterEach(() => {
  p.close()
  rmSync(dir, { recursive: true, force: true })
})

describe("learned pairs", () => {
  it("corroborates the pair when an expansion-rescued hit is marked useful", () => {
    // a memory the concept table can only reach via expansion
    p.memories.save({
      namespace: "global",
      type: "preference",
      content: "Never store secrets in plain text config files",
      importance: 0.8,
    })
    // the query's original tokens are all Chinese bigrams the memory cannot
    // contain - the hit is expansion-only, so the rescue proves the pair
    const hits = p.search.search({
      query: "密钥能不能直接写在配置文件里",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits.length).toBe(1)
    expect(hits[0]!.expansionOnly).toBe(true)

    // marking the hit useful corroborates every pair that produced it
    p.memories.feedback({ id: hits[0]!.id, useful: true })
    const pairs = storage.listLearnedPairs()
    expect(pairs.length).toBeGreaterThan(0)
    expect(pairs[0]!.evidence).toBe(1)
    expect(pairs.some((pair) => pair.source === "密钥")).toBe(true)
  })

  it("does not corroborate on a literal hit (nothing learned from it)", () => {
    p.memories.save({
      namespace: "global",
      type: "fact",
      content: "the metrics endpoint listens on port 9090",
      importance: 0.6,
    })
    const hits = p.search.search({
      query: "which port does the metrics endpoint use",
      limit: 3,
      includeEpisodes: false,
    })
    expect(hits[0]!.expansionOnly).toBe(false)
    p.memories.feedback({ id: hits[0]!.id, useful: true })
    expect(storage.listLearnedPairs()).toHaveLength(0)
  })

  it("activates a pair for expansion after 3 corroborations", () => {
    // a pair the curated table does NOT know about
    for (let i = 0; i < 3; i++) {
      storage.corroborateLearnedPair("灰度", "canary")
    }
    // before activation the pair has no effect
    storage.corroborateLearnedPair("预热", "warmup")
    const without = expandQuery("灰度发布要注意什么")
    expect(without.added).not.toContain("canary")
    // after 3 corroborations the search service expands with it
    const hits = (() => {
      p.memories.save({
        namespace: "global",
        type: "instruction",
        content: "watch the canary metrics before a full rollout",
        importance: 0.7,
      })
      return p.search.search({ query: "灰度发布要注意什么", limit: 3, includeEpisodes: false })
    })()
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]!.memory!.content).toContain("canary")
  })
})

describe("importance calibration", () => {
  it("nudges importance for memories with >= 3 outcome events, pinned exempt", () => {
    const useful = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a fact that keeps proving useful",
      importance: 0.5,
    }).memory
    const useless = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a fact that keeps wasting reads",
      importance: 0.5,
    }).memory
    const pinned = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a pinned fact with feedback",
      importance: 0.5,
      pinned: true,
    }).memory
    // the evidence gate needs labeled queries: surface the memories first,
    // then the feedback writes the outcome labels back onto the query log
    p.search.search({ query: "fact", limit: 5, includeEpisodes: false })
    for (let i = 0; i < 3; i++) p.memories.feedback({ id: useful.id, useful: true })
    for (let i = 0; i < 3; i++) p.memories.feedback({ id: useless.id, useful: false })
    for (let i = 0; i < 3; i++) p.memories.feedback({ id: pinned.id, useful: true })

    // seed the recall counters for the evidence gate
    for (let i = 0; i < 120; i++) storage.recordMetric("hook:recall:hits", 1)
    p.optimizer.optimize(30, false)

    expect(p.memories.get(useful.id)!.importance).toBeCloseTo(0.55, 5)
    expect(p.memories.get(useless.id)!.importance).toBeCloseTo(0.45, 5)
    // pinned is exempt no matter the feedback
    expect(p.memories.get(pinned.id)!.importance).toBe(0.5)
  })

  it("does not nudge below the noise floor or below 3 events", () => {
    const two = p.memories.save({
      namespace: "global",
      type: "fact",
      content: "a fact with only two outcomes",
      importance: 0.5,
    }).memory
    p.search.search({ query: "two outcomes", limit: 5, includeEpisodes: false })
    p.memories.feedback({ id: two.id, useful: true })
    p.memories.feedback({ id: two.id, useful: true })
    for (let i = 0; i < 120; i++) storage.recordMetric("hook:recall:hits", 1)
    p.optimizer.optimize(30, false)
    expect(p.memories.get(two.id)!.importance).toBe(0.5)
  })
})
