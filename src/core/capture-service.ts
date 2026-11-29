import { v7 as uuidv7 } from "uuid"
import type { Storage } from "../storage/storage.js"
import {
  type CaptureInput,
  CaptureInputSchema,
  type CaptureResult,
  type Episode,
  type Memory,
} from "../types.js"
import { DEFAULT_EXTRACTORS, type Extractor } from "./extractors.js"
import type { MemoryService } from "./memory-service.js"
import { contentHash, stripPrivate } from "./text.js"

export class CaptureService {
  constructor(
    private readonly storage: Storage,
    private readonly memories: MemoryService,
    private readonly extractors: Extractor[] = DEFAULT_EXTRACTORS,
    private readonly maxExtractChars = 20000,
  ) {}

  /**
   * Capture a raw event. Pipeline:
   * privacy filter -> lossless episode archive (hash-deduped)
   * -> deterministic structured extraction -> memories (hash-deduped).
   */
  capture(input: CaptureInput): CaptureResult | null {
    const start = Date.now()
    try {
      return this.run(input)
    } finally {
      this.storage.recordMetric("capture", Date.now() - start)
    }
  }

  private run(input: CaptureInput): CaptureResult | null {
    const parsed = CaptureInputSchema.parse(input)

    const clean = stripPrivate(parsed.content)
    if (!clean) {
      // fully private: nothing stored at all
      const now = Date.now()
      const empty: Episode = {
        id: uuidv7(),
        namespace: parsed.namespace,
        sessionId: parsed.sessionId ?? null,
        kind: parsed.kind,
        content: "",
        metadata: { ...parsed.metadata, dropped: "private" },
        contentHash: "",
        createdAt: now,
        compressed: false,
        digest: null,
      }
      return { episode: empty, deduplicated: false, extracted: [] }
    }

    const hash = contentHash(clean)
    const existing = this.storage.findEpisodeByHash(hash)
    if (existing) {
      return { episode: existing, deduplicated: true, extracted: [] }
    }

    const episode: Episode = {
      id: uuidv7(),
      namespace: parsed.namespace,
      sessionId: parsed.sessionId ?? null,
      kind: parsed.kind,
      content: clean,
      metadata: parsed.metadata,
      contentHash: hash,
      createdAt: Date.now(),
      compressed: false,
      digest: null,
    }
    this.storage.insertEpisode(episode)

    const extracted: Memory[] = []
    if (parsed.extract && clean.length <= this.maxExtractChars) {
      for (const extractor of this.extractors) {
        for (const candidate of extractor(episode)) {
          extracted.push(this.memories.save(candidate).memory)
        }
      }
    }

    return { episode, deduplicated: false, extracted }
  }
}
