import { join } from "node:path"
import { type Config, ConfigSchema, geoplanaHome } from "../config.js"
import type { Storage } from "../storage/storage.js"
import { CaptureService } from "./capture-service.js"
import { ContextService } from "./context-service.js"
import { MemoryService } from "./memory-service.js"
import { MigrateService } from "./migrate-service.js"
import { OptimizeService } from "./optimize-service.js"
import { RetentionService } from "./retention-service.js"
import { SearchService } from "./search-service.js"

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
  /** parsed configuration (recall intent, retention, capture limits, ...) */
  readonly config: Config

  constructor(
    readonly storage: Storage,
    config?: Config,
  ) {
    const cfg = ConfigSchema.parse(config ?? {})
    this.config = cfg
    this.memories = new MemoryService(storage)
    this.search = new SearchService(storage, {
      expansion: cfg.recall.expansion,
      queryLog: cfg.metrics.queryLog,
    })
    this.capture = new CaptureService(
      storage,
      this.memories,
      undefined,
      cfg.capture.maxExtractChars,
    )
    this.context = new ContextService(storage)
    this.retention = new RetentionService(storage, cfg, join(geoplanaHome(), "backups"))
    this.migrate = new MigrateService(storage)
    this.optimizer = new OptimizeService(storage, cfg)
  }

  close(): void {
    this.storage.close()
  }
}
