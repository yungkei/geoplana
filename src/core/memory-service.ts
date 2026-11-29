import { v7 as uuidv7 } from "uuid"
import type { Storage } from "../storage/storage.js"
import {
  type ConflictCandidate,
  type Memory,
  type MemoryType,
  type ResolveConflictInput,
  ResolveConflictInputSchema,
  type SaveMemoryInput,
  SaveMemoryInputSchema,
  type UpdateMemoryInput,
  UpdateMemoryInputSchema,
} from "../types.js"
import { contentHash } from "./text.js"

export class MemoryService {
  constructor(private readonly storage: Storage) {}

  /**
   * Save a memory. Exact content duplicates (per namespace) are merged:
   * importance is bumped and the existing record is returned.
   * `supersedes` marks the old memory as replaced (kept for history).
   *
   * When similar memories of the same type exist in the namespace, they are
   * returned as `conflicts` — nothing is overwritten automatically; the
   * caller (agent) should present them to the user and call resolve().
   */
  save(input: SaveMemoryInput): {
    memory: Memory
    merged: boolean
    conflicts: ConflictCandidate[]
  } {
    const parsed = SaveMemoryInputSchema.parse(input)
    // extractors may provide a normalized dedupe key (e.g. volatile command
    // args collapsed) so logically-identical items merge, not just exact text
    const dedupeKey = parsed.metadata.dedupeKey
    const hash = contentHash(typeof dedupeKey === "string" ? dedupeKey : parsed.content)

    const dup = this.storage.findMemoryByHash(parsed.namespace, hash)
    if (dup && !dup.supersededBy) {
      this.storage.bumpImportance(dup.id, 0.05)
      this.storage.touchMemory(dup.id)
      return {
        memory: this.storage.getMemory(dup.id)!,
        merged: true,
        conflicts: [],
      }
    }

    const now = Date.now()
    const memory: Memory = {
      id: uuidv7(),
      namespace: parsed.namespace,
      type: parsed.type,
      content: parsed.content,
      summary: parsed.summary ?? null,
      tags: parsed.tags,
      metadata: parsed.metadata,
      importance: parsed.importance,
      pinned: parsed.pinned,
      supersededBy: null,
      sourceEpisodeId: parsed.sourceEpisodeId ?? null,
      contentHash: hash,
      accessCount: 0,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
    }
    this.storage.insertMemory(memory)
    if (parsed.supersedes) {
      this.storage.supersede(parsed.supersedes, memory.id)
    }
    const conflicts = this.detectConflicts(memory)
    // outcome counter: how often a save collides with existing memories.
    // A rising rate means extraction is too fragmented (or the namespace is
    // too noisy) - the quality signal for the memory layer.
    this.storage.recordMetric("save:conflicts", conflicts.length)
    return { memory, merged: false, conflicts }
  }

  /**
   * Find existing memories of the same namespace+type that look related.
   * Candidates only — no automatic overwrite (user decides via resolve()).
   */
  private detectConflicts(memory: Memory): ConflictCandidate[] {
    const rows = this.storage.searchMemories(memory.content.slice(0, 200), {
      namespaces: [memory.namespace],
      types: [memory.type],
      limit: 5,
    })
    const out: ConflictCandidate[] = []
    for (const row of rows) {
      if (row.id === memory.id) continue
      const m = this.storage.getMemory(row.id)
      if (!m) continue
      out.push({
        id: m.id,
        type: m.type,
        summary: m.summary ?? m.content.slice(0, 120),
        content: m.content,
        importance: m.importance,
        createdAt: m.createdAt,
      })
      if (out.length >= 3) break
    }
    return out
  }

  /**
   * Resolve a conflict reported by save(). The user's choice wins:
   *  - keep-new: old memory is superseded (kept for history, excluded by default)
   *  - keep-old: the new memory is deleted
   *  - keep-both: both stay active (e.g. different scopes)
   */
  resolve(input: ResolveConflictInput): {
    action: string
    newId: string
    oldId: string
  } {
    const parsed = ResolveConflictInputSchema.parse(input)
    const newMem = this.storage.getMemory(parsed.newId)
    const oldMem = this.storage.getMemory(parsed.oldId)
    if (!newMem) throw new Error(`memory not found: ${parsed.newId}`)
    if (!oldMem) throw new Error(`memory not found: ${parsed.oldId}`)

    switch (parsed.action) {
      case "keep-new":
        this.storage.supersede(parsed.oldId, parsed.newId)
        break
      case "keep-old":
        this.storage.deleteMemory(parsed.newId)
        break
      case "keep-both":
        // both stay active; nothing to change
        break
    }
    return { action: parsed.action, newId: parsed.newId, oldId: parsed.oldId }
  }

  get(id: string): Memory | null {
    const memory = this.storage.getMemory(id)
    if (!memory) return null
    this.storage.touchMemory(id)
    return this.storage.getMemory(id)
  }

  update(id: string, patch: UpdateMemoryInput): Memory | null {
    return this.storage.updateMemory(id, UpdateMemoryInputSchema.parse(patch))
  }

  delete(id: string): boolean {
    return this.storage.deleteMemory(id)
  }

  list(filter: {
    namespaces?: string[]
    types?: MemoryType[]
    includeSuperseded?: boolean
    limit?: number
    offset?: number
  }): Memory[] {
    return this.storage.listMemories(filter)
  }
}
