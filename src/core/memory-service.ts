import { v7 as uuidv7 } from "uuid"
import type { EmbeddingProvider } from "../embedding/provider.js"
import type { Storage } from "../storage/storage.js"
import {
  type ConflictCandidate,
  type Episode,
  type FeedbackInput,
  FeedbackInputSchema,
  type Memory,
  type MemoryType,
  type ResolveConflictInput,
  ResolveConflictInputSchema,
  type SaveMemoryInput,
  SaveMemoryInputSchema,
  type UpdateMemoryInput,
  UpdateMemoryInputSchema,
} from "../types.js"
import { extractorNameForTag, SUSPENSION } from "./extractors.js"
import { setExtractorSuspended } from "./params.js"
import { creditAfterExplicitUse, isCreditCooling } from "./recall-policy.js"
import { projectNamespace } from "./scope.js"
import {
  CONFLICT_OVERLAP,
  isConflictSilenced,
  NEAR_DUP_OVERLAP,
  overlapCoefficient,
  SINGLE_SLOT_TYPES,
  shingles,
} from "./similarity.js"
import { contentHash } from "./text.js"

/**
 * How far back a query-log entry can credit a search with the use of a
 * memory it surfaced. Feedback often arrives at the end of a session, so
 * the window is generous; the strongest signal wins (first matching hit).
 */
const ATTRIBUTION_WINDOW_MS = 7 * 86_400_000
const DAY_MS = 86_400_000

export class MemoryService {
  constructor(
    private readonly storage: Storage,
    private readonly embedding?: EmbeddingProvider,
  ) {}

  /**
   * In-flight vector writes (docs/EMBEDDING-DESIGN.md): the save/update
   * APIs stay synchronous, so vectors are embedded in the background and
   * one-shot callers (CLI commands) await flushEmbeddings before exit.
   * A failed embed never blocks or fails the save - the memory is
   * complete without its vector and the lazy backfill picks it up.
   */
  private readonly pendingEmbeds = new Set<Promise<void>>()

  private scheduleEmbed(id: string, content: string): void {
    if (!this.embedding) return
    const provider = this.embedding
    const task = provider
      .embed([content])
      .then(async (vectors) => {
        if (vectors[0]) this.storage.setMemoryEmbedding(id, provider.name, vectors[0])
      })
      .catch(() => {
        // degrade silently: the backfill queue (memoriesMissingEmbeddings)
        // retries on a later search/startup
      })
      .finally(() => this.pendingEmbeds.delete(task))
    this.pendingEmbeds.add(task)
  }

  /** drain in-flight vector writes (CLI one-shot commands call this before exit) */
  async flushEmbeddings(): Promise<void> {
    while (this.pendingEmbeds.size > 0) {
      await Promise.all([...this.pendingEmbeds])
    }
  }

  /**
   * Save a memory. Exact content duplicates (per namespace) are merged:
   * importance is bumped and the existing record is returned.
   * `supersedes` marks the old memory as replaced (kept for history).
   *
   * When similar memories of the same single-slot type exist in the
   * namespace, they are returned as `conflicts` — nothing is overwritten
   * automatically; the caller (agent) should present genuine
   * contradictions to the user and call resolve(). Non-slot types
   * (context/error/fact) never conflict, and a pair the user already
   * adjudicated with keep-both is suppressed (docs: CONFLICT-PRECISION).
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
      // no Matthew effect: an item already cooling down from repeated
      // ignored injections must not gain importance by being re-merged
      if (!isCreditCooling(dup)) this.storage.bumpImportance(dup.id, 0.05)
      this.storage.touchMemory(dup.id)
      // merge counter: a rising rate means extraction keeps producing the
      // same candidates (dedupe working), or a memory is being re-stated
      this.storage.recordMetric("save:merged", 1)
      return {
        memory: this.storage.getMemory(dup.id)!,
        merged: true,
        conflicts: [],
      }
    }

    const now = Date.now()
    const metadata: Record<string, unknown> = { ...parsed.metadata }
    if (parsed.context) {
      // UMP context fields live under metadata.umpContext (separate from any
      // legacy free-form metadata key named "context")
      metadata.umpContext = {
        ...((metadata.umpContext as Record<string, unknown> | undefined) ?? {}),
        ...parsed.context,
      }
    }
    const memory: Memory = {
      id: uuidv7(),
      namespace: parsed.namespace,
      type: parsed.type,
      content: parsed.content,
      summary: parsed.summary ?? null,
      tags: parsed.tags,
      metadata,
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
    this.scheduleEmbed(memory.id, memory.content)
    if (parsed.supersedes) {
      this.storage.supersede(parsed.supersedes, memory.id)
      // churn counter: how often memories are replaced by newer ones
      this.storage.recordMetric("save:supersedes", 1)
    }
    const conflicts = this.detectConflicts(memory)
    // outcome counter: how often a save collides with existing memories.
    // A rising rate means extraction is too fragmented (or the namespace is
    // too noisy) - the quality signal for the memory layer.
    this.storage.recordMetric("save:conflicts", conflicts.length)
    if (
      parsed.metadata.correction === "explicit-user" &&
      !parsed.supersedes &&
      conflicts.length > 0
    ) {
      // The user explicitly retired the old value ("作废", "switch to X").
      // Resolve only the same-slot conflicts detected above; a merely similar
      // statement without replacement language still returns its conflicts.
      for (const conflict of conflicts) {
        this.storage.supersede(conflict.id, memory.id)
        this.storage.recordMetric("save:supersedes", 1)
      }
      return { memory, merged: false, conflicts: [] }
    }
    return { memory, merged: false, conflicts }
  }

  /**
   * Find existing memories of the same namespace+type that look related,
   * and classify them by overlap (docs: write-path optimization). The old
   * behavior reported every FTS neighbor as a conflict - measured on the
   * real store, every resolution of those reports was keep-both, i.e. a
   * false positive. Now:
   *  - single-slot types only (docs: CONFLICT-PRECISION F2): a conflict
   *    means two memories claiming one slot; context/error/fact are
   *    observations, so template-like neighbors (compaction snapshots,
   *    repeated error snippets) never reach the agent
   *  - adjudicated keep-both pairs are suppressed (F1)
   *  - overlap >= NEAR_DUP_OVERLAP: auto-supersede (restatement replaced)
   *  - overlap >= CONFLICT_OVERLAP: genuine conflict candidate
   *  - below: lexical neighbor only, not reported
   */
  private detectConflicts(memory: Memory): ConflictCandidate[] {
    const rows = this.storage.searchMemories(memory.content.slice(0, 200), {
      namespaces: [memory.namespace],
      types: [memory.type],
      limit: 5,
    })
    const newShingles = shingles(memory.content)
    const out: ConflictCandidate[] = []
    for (const row of rows) {
      if (row.id === memory.id) continue
      const m = this.storage.getMemory(row.id)
      if (!m) continue
      if (!SINGLE_SLOT_TYPES.has(m.type)) continue
      if (isConflictSilenced(memory, m)) continue
      const overlap = overlapCoefficient(newShingles, shingles(m.content))
      if (overlap >= NEAR_DUP_OVERLAP) {
        // near-duplicate restatement: the new memory supersedes the old.
        // The old row is kept (supersededBy) - self-correction, not deletion.
        this.storage.supersede(m.id, memory.id)
        this.storage.recordMetric("save:supersedes", 1)
        continue
      }
      if (overlap < CONFLICT_OVERLAP) continue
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
        // both stay active; the verdict itself ("these coexist fine") is
        // recorded on both memories so this pair is never flagged again
        this.silenceConflictPair(newMem, oldMem)
        break
    }
    // resolution counter per action: keep-new means the conflict was real
    // (a genuine replacement), keep-old means the new memory was redundant,
    // keep-both means the conflict detection fired a false positive. The
    // distribution is the precision measurement of conflict detection.
    this.storage.recordMetric(`resolve:${parsed.action}`, 1)
    // P2 flow evidence: the correction becomes a note episode so the
    // session flow can render a paired correction node
    this.writeFlowNote({
      event: "resolve",
      action: parsed.action,
      ids: [parsed.newId, parsed.oldId],
      sessionId: parsed.sessionId,
      namespace: newMem.namespace,
    })
    return { action: parsed.action, newId: parsed.newId, oldId: parsed.oldId }
  }

  /**
   * Record a keep-both adjudication on both memories: each carries the
   * other's id in metadata.conflictSilencedWith, FIFO-capped so metadata
   * stays bounded (docs: CONFLICT-PRECISION F1). Nothing is deleted or
   * deactivated - the detectors just skip exactly this pair from now on,
   * and memory_update can clear the ledger if the content changes.
   */
  private silenceConflictPair(a: Memory, b: Memory): void {
    const CAP = 32
    for (const [self, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const current = self.metadata.conflictSilencedWith
      const list: unknown[] = Array.isArray(current) ? [...current] : []
      if (list.includes(other.id)) continue
      list.push(other.id)
      this.storage.updateMemory(self.id, {
        metadata: { ...self.metadata, conflictSilencedWith: list.slice(-CAP) },
      })
    }
  }

  get(id: string): Memory | null {
    const memory = this.storage.getMemory(id)
    if (!memory) return null
    this.storage.touchMemory(id)
    // implicit outcome attribution: the agent deliberately fetched a memory
    // that a recent search surfaced - that search produced something useful
    this.attributeUse(id)
    return this.storage.getMemory(id)
  }

  /**
   * Explicit outcome feedback on a memory that was used. The counters live
   * in the memory metadata and are data for the quality report and later
   * self-tuning - they deliberately do not move the ranking yet.
   *
   * Useful feedback also credits the search that surfaced the memory
   * (recall:used), which is how the zero-hit measurement learns the
   * difference between "no hits" and "hits, but none of them helped".
   * Either way the outcome is written back onto the query-log hit that
   * surfaced it, so a query can be labeled used/useless - the per-query
   * outcome the global counter cannot express.
   */
  feedback(input: FeedbackInput): { memory: Memory; creditedRank: number | null } {
    const parsed = FeedbackInputSchema.parse(input)
    const memory = this.storage.getMemory(parsed.id)
    if (!memory) throw new Error(`memory not found: ${parsed.id}`)
    const key = parsed.useful ? "feedbackUseful" : "feedbackUseless"
    const count = typeof memory.metadata[key] === "number" ? (memory.metadata[key] as number) : 0
    const metadata: Record<string, unknown> = { ...memory.metadata, [key]: count + 1 }
    if (parsed.useful) {
      // explicit user usefulness overrides implicit cooldown immediately
      const nextCredit = creditAfterExplicitUse(memory)
      if (nextCredit) metadata.recallCredit = nextCredit
    }
    const updated = this.storage.updateMemory(parsed.id, { metadata })!
    this.storage.recordMetric(parsed.useful ? "feedback:useful" : "feedback:useless", 1)
    this.recordExtractorOutcome(memory, parsed.useful)
    if (!parsed.useful) {
      const surfaced = this.findSurfacedHit(parsed.id)
      if (surfaced) this.markHit(surfaced, { useless: true })
      return { memory: updated, creditedRank: null }
    }
    const creditedRank = this.attributeUse(parsed.id, { useful: true })
    this.promoteAiDerived(updated)
    return { memory: updated, creditedRank }
  }

  /**
   * Evidence-driven promotion for AI-derived memories (user decision
   * 2026-12-15: no approval prompts). Useful feedback IS the approval:
   * each useful outcome raises the confidence a little, and two useful
   * outcomes earn the shared project scope. Memories nobody ever finds
   * useful simply stay in session scope and fade with the retention
   * curve - no human intervention anywhere in the loop.
   */
  private promoteAiDerived(memory: Memory): void {
    const provenance = memory.metadata.provenance
    if (provenance !== "ai_derived" && provenance !== "qa_derived") return
    const previous =
      typeof memory.metadata.aiUsefulEvidence === "number"
        ? (memory.metadata.aiUsefulEvidence as number)
        : 0
    const evidence = previous + 1
    const next: Record<string, unknown> = { ...memory.metadata, aiUsefulEvidence: evidence }
    const PROMOTE_AT = 2
    const projectDir = typeof next.projectDir === "string" ? next.projectDir : undefined
    if (evidence >= PROMOTE_AT && memory.namespace.startsWith("session:") && projectDir) {
      // earned sharing: the memory proved useful more than once, so it
      // leaves the session silo and becomes visible to later sessions
      this.storage.moveMemoryToNamespace(memory.id, projectNamespace(projectDir))
      next.confidence = 0.7
      next.scope = "project"
      if (next.umpContext && typeof next.umpContext === "object") {
        // evidence promotion confirms a proposed claim into accepted state
        next.umpContext = {
          ...(next.umpContext as Record<string, unknown>),
          state: "accepted",
        }
      }
    } else {
      const confidence = typeof next.confidence === "number" ? next.confidence : 0.4
      next.confidence = Math.min(0.7, confidence + 0.1)
    }
    this.storage.updateMemory(memory.id, { metadata: next })
  }

  /**
   * Per-extractor outcome counters and suspension evaluation
   * (docs/SELF-TUNING.md §11b): feedback on an auto:<tag> memory is the
   * producing extractor's outcome. >= threshold useless outcomes with
   * zero useful ones inside the evidence window suspend the extractor for
   * new captures; any useful outcome reverses the suspension - the
   * evidence that changed reverses the evidence that suspended it. The
   * flag lives in the params table (auditable, restorable, never a
   * delete); this method only ever writes it when the value changes.
   */
  private recordExtractorOutcome(memory: Memory, useful: boolean): void {
    const tag = memory.tags.find((t) => extractorNameForTag(t) !== undefined)
    const name = tag ? extractorNameForTag(tag) : undefined
    if (!name) return
    this.storage.recordMetric(`extract:${name}:${useful ? "useful" : "useless"}`, 1)
    const since = Date.now() - SUSPENSION.windowDays * DAY_MS
    if (useful) {
      setExtractorSuspended(this.storage, name, false)
      return
    }
    const usefulCount = this.storage.metricsSince(since, `extract:${name}:useful`).length
    const uselessCount = this.storage.metricsSince(since, `extract:${name}:useless`).length
    if (uselessCount >= SUSPENSION.threshold && usefulCount === 0) {
      setExtractorSuspended(this.storage, name, true)
    }
  }

  /**
   * Credit the most recent query-log entry that surfaced this memory. The
   * metric value is the rank the memory had in that search, so the quality
   * report can tell "found at rank 1" from "found, but buried". The hit in
   * the log is marked too (write-back), which is what makes per-query
   * outcomes - and the labeled-outcome exit gate for self-tuning - countable.
   *
   * Learned-pairs corroboration (docs/SELF-TUNING.md §5): when the credited
   * hit was expansion-rescued, the pairs that produced it earned their keep,
   * so each gets one corroboration toward activation.
   */
  private attributeUse(id: string, extraFlags?: Record<string, unknown>): number | null {
    const found = this.findSurfacedHit(id)
    if (!found) return null
    this.storage.recordMetric("recall:used", found.rank)
    this.markHit(found, { used: true, ...extraFlags })
    this.corroboratePairs(found)
    return found.rank
  }

  /**
   * Corroborate the expansion pairs of a query whose expansion-rescued hit
   * was just credited as used. Only pairs whose target was actually an
   * expansion-added term count; a literal hit proves nothing about them.
   * Never throws - corroboration is best-effort evidence.
   */
  private corroboratePairs(found: { episode: Episode; index: number }): void {
    try {
      const hits = found.episode.metadata.hits
      if (!Array.isArray(hits)) return
      const hit = hits[found.index] as { expansionOnly?: unknown } | null
      if (hit?.expansionOnly !== true) return
      const expansion = found.episode.metadata.expansion as { pairs?: unknown } | undefined
      if (!expansion || !Array.isArray(expansion.pairs)) return
      for (const pair of expansion.pairs) {
        if (typeof pair !== "object" || pair === null) continue
        const record = pair as { source?: unknown; target?: unknown }
        if (typeof record.source === "string" && typeof record.target === "string") {
          this.storage.corroborateLearnedPair(record.source, record.target)
        }
      }
    } catch {
      // evidence must never break the feedback path
    }
  }

  /** locate the newest query-log hit that surfaced this memory id */
  private findSurfacedHit(id: string): { episode: Episode; index: number; rank: number } | null {
    const episodes = this.storage.listEpisodes({
      kind: "query",
      createdAfter: Date.now() - ATTRIBUTION_WINDOW_MS,
      limit: 200,
    })
    for (const episode of episodes) {
      const hits = episode.metadata.hits
      if (!Array.isArray(hits)) continue
      for (let i = 0; i < hits.length; i++) {
        const record = hits[i] as { id?: unknown; rank?: unknown } | null
        if (typeof record !== "object" || record === null) continue
        if (record.id === id && typeof record.rank === "number") {
          return { episode, index: i, rank: record.rank }
        }
      }
    }
    return null
  }

  /**
   * Write an outcome flag onto a surfaced hit. The evidence layer must
   * never break the operation it observes, so a failed write-back is
   * swallowed - the global counters above still recorded the outcome.
   */
  private markHit(
    found: { episode: Episode; index: number },
    flags: Record<string, unknown>,
  ): void {
    const hits = found.episode.metadata.hits
    if (!Array.isArray(hits)) return
    const next = hits.map((h, i) =>
      i === found.index && typeof h === "object" && h !== null
        ? { ...h, ...flags, at: Date.now() }
        : h,
    )
    try {
      this.storage.updateEpisodeMetadata(found.episode.id, { hits: next })
    } catch {
      // write-back is best-effort evidence, never a user-facing failure
    }
  }

  update(id: string, patch: UpdateMemoryInput): Memory | null {
    const parsed = UpdateMemoryInputSchema.parse(patch)
    const updated = this.storage.updateMemory(id, parsed)
    if (updated) {
      // content changed -> the old vector is stale; re-embed lazily
      if (parsed.content !== undefined) this.scheduleEmbed(id, updated.content)
      this.writeFlowNote({
        event: "update",
        action: "update",
        ids: [id],
        sessionId: parsed.sessionId,
        namespace: updated.namespace,
      })
    }
    return updated
  }

  /**
   * P2 flow evidence (docs/FLOW-DESIGN.md section 5): corrections are
   * recorded as note episodes so the session flow can render a PAIRED
   * correction node. Additive and best-effort: a failed note never
   * breaks the correction itself. The session id comes from the
   * optional input - without it the note stays session-less and is not
   * attributed to any session's flow (attribution is never guessed).
   */
  private writeFlowNote(input: {
    event: "resolve" | "update"
    action: string
    ids: string[]
    sessionId?: string
    namespace: string
  }): void {
    const now = Date.now()
    try {
      this.storage.insertEpisode({
        id: uuidv7(),
        namespace: input.namespace,
        sessionId: input.sessionId ?? null,
        kind: "note",
        content: `${input.event} ${input.action}: ${input.ids.join(", ")}`,
        metadata: { event: input.event, action: input.action, ids: input.ids },
        contentHash: contentHash(`flow-note:${now}:${input.ids.join(",")}:${input.action}`),
        createdAt: now,
        compressed: false,
        digest: null,
      })
    } catch {
      // evidence is best-effort; the correction itself already succeeded
    }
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
