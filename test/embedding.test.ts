// Hybrid retrieval tests (docs/EMBEDDING-DESIGN.md): fake provider with
// deterministic bucket vectors - no HTTP, fully offline. The default
// (no query vector) must stay byte-identical to lexical-only behavior.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeAll, describe, expect, it } from "vitest"
import { Geoplana } from "../src/core/geoplana.js"
import { MemoryService } from "../src/core/memory-service.js"
import { SearchService } from "../src/core/search-service.js"
import type { EmbeddingProvider } from "../src/embedding/provider.js"
import { openMemoryDatabase } from "../src/storage/database.js"
import { SqliteStorage } from "../src/storage/sqlite-storage.js"

beforeAll(() => {
  process.env.GEOPLANA_HOME = mkdtempSync(join(tmpdir(), "geoplana-embed-"))
})

/** semantic buckets: qdrant/vector -> x, snake/pet -> y, everything else -> z */
class FakeProvider implements EmbeddingProvider {
  readonly name = "fake-embed"
  readonly dimensions = 3
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => {
      if (/qdrant|vector/i.test(text)) return [1, 0, 0]
      if (/snake|pet/i.test(text)) return [0, 1, 0]
      return [0, 0, 1]
    })
  }
}

function makeStorage(): SqliteStorage {
  return new SqliteStorage(openMemoryDatabase())
}

describe("hybrid retrieval", () => {
  it("save schedules the vector write; flush persists it with the model tag", async () => {
    const storage = makeStorage()
    const memories = new MemoryService(storage, new FakeProvider())
    const saved = memories.save({ namespace: "global", type: "fact", content: "qdrant local mode" })
    await memories.flushEmbeddings()
    const vectors = storage.memoryEmbeddings({ model: "fake-embed" })
    expect(vectors).toHaveLength(1)
    expect(vectors[0]!.id).toBe(saved.memory.id)
    expect([...vectors[0]!.vector]).toEqual([1, 0, 0])
    storage.close()
  })

  it("vector-only rescue: zero lexical overlap surfaces with the vec branch and floor", async () => {
    const storage = makeStorage()
    const provider = new FakeProvider()
    const memories = new MemoryService(storage, provider)
    memories.save({ namespace: "global", type: "fact", content: "my snakes" })
    await memories.flushEmbeddings()
    const search = new SearchService(storage, { queryLog: false, embeddingModel: provider.name })
    const query = "What pets does Jolene have?"
    // no query vector: the lexical pool cannot see "my snakes" at all
    const lexical = search.search({ query, namespaces: ["global"], includeEpisodes: false })
    expect(lexical).toHaveLength(0)
    const queryVector = (await provider.embed([query]))[0]
    const hybrid = search.search(
      { query, namespaces: ["global"], includeEpisodes: false },
      { queryVector },
    )
    expect(hybrid).toHaveLength(1)
    expect(hybrid[0]!.branch).toBe("vec")
    expect(hybrid[0]!.score).toBeGreaterThan(0)
    expect(hybrid[0]!.expansionOnly).toBe(false)
    storage.close()
  })

  it("vector backfill queue reports missing and stale rows", async () => {
    const storage = makeStorage()
    const memories = new MemoryService(storage, new FakeProvider())
    memories.save({ namespace: "global", type: "fact", content: "no vector yet" })
    // flush NOT called: the row is missing its vector
    let missing = storage.memoriesMissingEmbeddings("fake-embed", 10)
    expect(missing).toHaveLength(1)
    await memories.flushEmbeddings()
    missing = storage.memoriesMissingEmbeddings("fake-embed", 10)
    expect(missing).toHaveLength(0)
    // a different configured model marks the row stale again
    missing = storage.memoriesMissingEmbeddings("another-model", 10)
    expect(missing).toHaveLength(1)
    storage.close()
  })

  it("Geoplana backfill embeds the missing batch", async () => {
    const storage = makeStorage()
    const p = new Geoplana(storage)
    // inject the fake provider without touching the network
    ;(p as unknown as { embedding: EmbeddingProvider }).embedding = new FakeProvider()
    p.memories.save({ namespace: "global", type: "fact", content: "qdrant local mode" })
    const embedded = await p.ensureEmbeddings()
    expect(embedded).toBe(1)
    expect(storage.memoryEmbeddings({ model: "fake-embed" })).toHaveLength(1)
    const queryVector = await p.embedQuery("qdrant?")
    expect(queryVector).toEqual([1, 0, 0])
    p.close()
  })
})
