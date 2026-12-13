// Ollama embedding provider (docs/EMBEDDING-DESIGN.md). The HTTP call
// is async by nature; callers prefetch vectors in their async shell
// (MCP handler / CLI command / harness) and hand them to the sync
// search core. Every failure degrades to lexical-only retrieval, never
// to a user-facing error.
import type { EmbeddingProvider } from "./provider.js"

export class OllamaEmbeddingProvider implements EmbeddingProvider {
  readonly name: string
  dimensions = 0 // learned from the first response, for run metadata

  constructor(
    model: string,
    private readonly baseUrl: string,
    private readonly timeoutMs = 30_000,
  ) {
    this.name = model
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    const response = await fetch(`${this.baseUrl}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: this.name, input: texts }),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    if (!response.ok) throw new Error(`ollama embed ${response.status}: ${await response.text()}`)
    const data = (await response.json()) as { embeddings?: number[][] }
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
      throw new Error("ollama embed: response shape mismatch")
    }
    if (data.embeddings[0]) this.dimensions = data.embeddings[0].length
    return data.embeddings
  }
}
