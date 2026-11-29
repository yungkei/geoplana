/**
 * Embedding provider interface. Phase 1 ships only `none` (pure FTS).
 * Phase 2: local (transformers.js) and OpenAI-compatible providers,
 * plus sqlite-vec index + RRF fusion in SearchService.
 */
export interface EmbeddingProvider {
  readonly name: string
  readonly dimensions: number
  embed(texts: string[]): Promise<number[][]>
}

export const noneProvider: EmbeddingProvider = {
  name: "none",
  dimensions: 0,
  embed: async (texts) => texts.map(() => []),
}
