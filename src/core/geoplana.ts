import { join } from "node:path"
import { type Config, ConfigSchema, geoplanaHome } from "../config.js"
import { createEmbeddingProvider } from "../embedding/index.js"
import type { EmbeddingProvider } from "../embedding/provider.js"
import type { Storage } from "../storage/storage.js"
import { CaptureService } from "./capture-service.js"
import { ContextService } from "./context-service.js"
import { MemoryService } from "./memory-service.js"
import { MigrateService } from "./migrate-service.js"
import { OptimizeService } from "./optimize-service.js"
import { RetentionService } from "./retention-service.js"
import { SearchService } from "./search-service.js"
import { UmpService } from "./ump-service.js"

/** Facade wiring all core services. Shared by MCP / HTTP / CLI / adapters. */
export class Geoplana {
  readonly memories: MemoryService
  readonly search: SearchService
  readonly capture: CaptureService
  readonly context: ContextService
  readonly retention: RetentionService
  /** re-scopes memories captured before the scope routing rules existed */
  readonly migrate: MigrateService
  /** self-tuning parameter optimizer (docs/SELF-TUNING.md) */
  readonly optimizer: OptimizeService
  /** UMP two-tool consolidation + deterministic verifier */
  readonly ump: UmpService
  /** parsed configuration (recall intent, retention, capture limits, ...) */
  readonly config: Config
  /** optional hybrid-retrieval embedder; undefined = zero-dependency default */
  readonly embedding?: EmbeddingProvider

  constructor(
    readonly storage: Storage,
    config?: Config,
  ) {
    const cfg = ConfigSchema.parse(config ?? {})
    this.config = cfg
    this.embedding = createEmbeddingProvider(cfg.embedding)
    this.memories = new MemoryService(storage, this.embedding)
    this.search = new SearchService(storage, {
      expansion: cfg.recall.expansion,
      queryLog: cfg.metrics.queryLog,
      embeddingModel: this.embedding?.name,
    })
    this.capture = new CaptureService(
      storage,
      this.memories,
      undefined,
      cfg.capture.maxExtractChars,
      cfg.capture.extractionMode,
      { aiDerived: cfg.capture.aiDerived, qaDerived: cfg.capture.qaDerived },
    )
    this.ump = new UmpService(storage, this.memories, cfg)
    this.context = new ContextService(storage, cfg.recall)
    this.retention = new RetentionService(storage, cfg, join(geoplanaHome(), "backups"))
    this.migrate = new MigrateService(storage)
    this.optimizer = new OptimizeService(storage, cfg)
  }

  close(): void {
    this.storage.close()
  }

  /**
   * Prefetch a query vector for the hybrid read path (async shells:
   * MCP handlers, CLI commands, the bench harness). A failed or absent
   * embedder returns undefined and the search degrades to lexical-only
   * - retrieval never errors because an embedding endpoint is down.
   */
  async embedQuery(text: string): Promise<number[] | undefined> {
    if (!this.embedding) return undefined
    try {
      return (await this.embedding.embed([text]))[0]
    } catch {
      return undefined
    }
  }

  /**
   * Lazy vector backfill: memories whose embedding is missing or from
   * another model, one bounded batch per call. Async shells call this at
   * startup or before a search; the bench awaits it for deterministic
   * vectors. Returns the number of memories embedded.
   */
  async ensureEmbeddings(limit = 32): Promise<number> {
    if (!this.embedding) return 0
    const provider = this.embedding
    const missing = this.storage.memoriesMissingEmbeddings(provider.name, limit)
    if (missing.length === 0) return 0
    try {
      const vectors = await provider.embed(missing.map((m) => m.content))
      for (const [index, memory] of missing.entries()) {
        const vector = vectors[index]
        if (vector) this.storage.setMemoryEmbedding(memory.id, provider.name, vector)
      }
      return missing.length
    } catch {
      return 0
    }
  }
}
