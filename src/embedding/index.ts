// Provider factory: default `none` means NO network, NO schema writes,
// byte-identical retrieval (the zero-dependency promise). `local` opts
// into Ollama hybrid retrieval; the openai slot in the config schema is
// reserved and currently falls back to none with a warning-free no-op
// (documented in README when it lands).
import type { Config } from "../config.js"
import { OllamaEmbeddingProvider } from "./ollama.js"
import type { EmbeddingProvider } from "./provider.js"

export const DEFAULT_EMBED_MODEL = "bge-m3"
export const DEFAULT_EMBED_URL = "http://127.0.0.1:11434"

export function createEmbeddingProvider(
  config: Config["embedding"],
): EmbeddingProvider | undefined {
  if (config.provider === "local") {
    return new OllamaEmbeddingProvider(
      config.model ?? DEFAULT_EMBED_MODEL,
      config.baseUrl ?? DEFAULT_EMBED_URL,
    )
  }
  return undefined
}
