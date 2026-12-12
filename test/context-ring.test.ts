// Context ring.
//
// Measured failure (LOCOMO, 2026-12-08): 6 of 14 zeroHit queries had the
// annotated evidence turn stored immediately beside a retrieved turn -
// the lexically-matching turn is the question echo, and the answer itself
// shares no words with the question. These tests lock the ring's
// contract: a capture-order neighbour of a strong hit surfaces at a
// discount, a direct match always outranks its own context, superseded
// rows stay out, and the whole ring can be switched off.
import { describe, expect, it } from "vitest"
import { SearchService } from "../src/core/search-service.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"
import type { Memory } from "../src/types.js"

function makeStore(): { storage: SqliteStorage; insert: (id: string, content: string) => void } {
  const storage = new SqliteStorage(openMemoryDatabase())
  const insert = (id: string, content: string): void => {
    const memory: Memory = {
      id,
      namespace: "global",
      type: "fact",
      content,
      summary: null,
      tags: [],
      metadata: {},
      importance: 0.5,
      pinned: false,
      supersededBy: null,
      sourceEpisodeId: null,
      contentHash: `hash-${id}`,
      accessCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      lastAccessedAt: null,
    }
    storage.insertMemory(memory)
  }
  return { storage, insert }
}

describe("context ring", () => {
  // LOCOMO conv-43#q71 shape: the answer turn shares no words with the
  // question; the turn that does match sits immediately after it.
  it("surfaces the capture-order neighbour of a strong hit at a discount", () => {
    const { storage, insert } = makeStore()
    try {
      insert("a", "webhook retries use exponential backoff for every payload")
      insert("b", "the release was tagged v2 and shipped at dawn") // no overlap
      insert("c", "standup is at nine every morning")
      const search = new SearchService(
        storage,
        { queryLog: false },
        // pin the factor so the contract test does not depend on the
        // tuned default (docs/ring-sweep.ts owns the default's value)
        { contextNeighborFactor: 0.8 },
      )
      const hits = search.search({
        query: "webhook retry policy",
        namespaces: ["global"],
        limit: 5,
        includeEpisodes: false,
      })
      const direct = hits[0]!
      expect(direct.id).toBe("a")
      const ringed = hits.find((h) => h.id === "b")
      expect(ringed).toBeDefined()
      expect(ringed!.branch).toBe("ctx")
      // the discount is exact: neighbour score = parent score * factor
      expect(ringed!.score).toBeCloseTo(direct.score * 0.8, 9)
      // the direct match never loses to its own context
      expect(hits.findIndex((h) => h.id === "a")).toBeLessThan(hits.findIndex((h) => h.id === "b"))
    } finally {
      storage.close()
    }
  })

  // the neighbour on the OTHER side of the hit joins too, and the ring
  // is deterministic: same store, same query, same ranks and scores
  it("rings both sides deterministically", () => {
    const { storage, insert } = makeStore()
    try {
      insert("a", "before the hit turn")
      insert("b", "deploy freezes happen every friday afternoon without exception")
      insert("c", "after the hit turn")
      const search = new SearchService(storage, { queryLog: false })
      const query = {
        query: "deploy freeze friday",
        namespaces: ["global"],
        limit: 5,
        includeEpisodes: false,
      }
      const first = search.search(query)
      const second = search.search(query)
      expect(first.map((h) => h.id)).toEqual(second.map((h) => h.id))
      // scores drift at the 1e-10 level only: recencyFactor reads the
      // wall clock between the two calls, so compare to 6 decimals
      for (const [i, h] of first.entries()) {
        expect(h.score).toBeCloseTo(second[i]!.score, 6)
      }
      const ids = first.map((h) => h.id)
      expect(ids).toContain("a")
      expect(ids).toContain("c")
      expect(first.find((h) => h.id === "a")!.branch).toBe("ctx")
      expect(first.find((h) => h.id === "c")!.branch).toBe("ctx")
    } finally {
      storage.close()
    }
  })

  // contextExpandTopK: 0 restores the plain retrieval behaviour - no
  // candidate may enter the result that no branch matched
  it("switches off entirely with contextExpandTopK: 0", () => {
    const { storage, insert } = makeStore()
    try {
      insert("a", "webhook retries use exponential backoff for every payload")
      insert("b", "the release was tagged v2 and shipped at dawn")
      const search = new SearchService(storage, { queryLog: false }, { contextExpandTopK: 0 })
      const hits = search.search({
        query: "webhook retry policy",
        namespaces: ["global"],
        limit: 5,
        includeEpisodes: false,
      })
      expect(hits.map((h) => h.id)).toEqual(["a"])
      expect(hits.some((h) => h.branch === "ctx")).toBe(false)
    } finally {
      storage.close()
    }
  })

  // supersession is a stronger claim than adjacency: a ringed neighbour
  // that has been superseded stays out unless the caller opts in
  it("keeps superseded neighbours out of the ring", () => {
    const { storage, insert } = makeStore()
    try {
      insert("a", "webhook retries use exponential backoff for every payload")
      insert("b", "the release was tagged v2 and shipped at dawn")
      insert("c", "superseding replacement for the release note")
      storage.supersede("b", "c")
      const search = new SearchService(storage, { queryLog: false })
      const hits = search.search({
        query: "webhook retry policy",
        namespaces: ["global"],
        limit: 5,
        includeEpisodes: false,
      })
      expect(hits.map((h) => h.id)).not.toContain("b")
      expect(hits.map((h) => h.id)).toContain("a")
    } finally {
      storage.close()
    }
  })
})
