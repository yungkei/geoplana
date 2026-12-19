import { v7 as uuidv7 } from "uuid"
import type { Storage } from "../storage/storage.js"
import {
  type CaptureConflict,
  type CaptureInput,
  CaptureInputSchema,
  type CaptureResult,
  type Episode,
  type Memory,
  type SaveMemoryInput,
} from "../types.js"
import { DEFAULT_EXTRACTORS, type Extractor, episodeRole } from "./extractors.js"
import type { MemoryService } from "./memory-service.js"
import { suspendedExtractors } from "./params.js"
import { projectDirOf, projectNamespace, scopeForType } from "./scope.js"
import { statementIssue } from "./statement.js"
import { contentHash, stripPrivate } from "./text.js"

/** "change that/this plan to X", with a bounded gap before the replacement verb */
const ANAPHORIC_CORRECTION =
  /(?:把)?(?:那个|这个|上述|前面|之前)(?:方案|决定|选择|工具|做法).{0,40}(?:改为|改成|改用|换成)/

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
      return { episode: empty, deduplicated: false, extracted: [], conflicts: [] }
    }

    const hash = contentHash(clean)
    const existing = this.storage.findEpisodeByHash(hash)
    if (existing) {
      return { episode: existing, deduplicated: true, extracted: [], conflicts: [] }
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
    const conflicts: CaptureConflict[] = []
    if (parsed.extract && clean.length <= this.maxExtractChars) {
      // Q&A pair detection (docs/REVIEW-EVALUATION / user decision
      // 2026-12-15): an assistant answer following a user question in the
      // same session is durable knowledge. Attach the pair as metadata so
      // qaDerivedExtractor can mine it - the raw episodes stay unchanged.
      // Anaphoric corrections get the same treatment: context is metadata
      // for extraction only and never rewrites the archived episode.
      const episodeForExtraction = this.attachDecisionContext(this.attachQaPair(episode))
      // feedback-driven suspension (docs/SELF-TUNING.md §11b): an extractor
      // whose memories kept drawing useless feedback is skipped for new
      // captures. The episode archive is unaffected - only extraction is
      // suspended, and the counter below is the evidence that it fired.
      const suspended = suspendedExtractors(this.storage)
      for (const extractor of this.extractors) {
        if (suspended.has(extractor.name)) {
          this.storage.recordMetric(`extract:${extractor.name}:suspended`, 1)
          continue
        }
        const candidates = extractor(episodeForExtraction)
        // per-extractor outcome counter: the zero rate over time tells which
        // extractor never fires (dead weight) and which one produces the
        // memories that later prove useful
        this.storage.recordMetric(`extract:${extractor.name}`, candidates.length)
        for (const candidate of candidates) {
          const saved = this.memories.save(this.route(candidate, episode))
          extracted.push(saved.memory)
          if (saved.conflicts.length > 0) {
            conflicts.push({ memoryId: saved.memory.id, candidates: saved.conflicts })
          }
        }
      }
    }

    return { episode, deduplicated: false, extracted, conflicts }
  }

  /**
   * Route an extracted memory to the scope its durability deserves.
   *
   * Without this, every auto-extracted memory - including the decisions and
   * preferences that are supposed to outlive the conversation - lands in the
   * session namespace, where no later session can find it. Session scope
   * keeps what belongs to the conversation (commands, file manifests,
   * snapshots); decisions and preferences move to the project scope, which
   * every session of that repository reads.
   *
   * A statement only leaves session scope when it is complete AND its
   * source episode recorded the user's voice: a fragment promoted into a
   * shared scope would be read by every future session, and an episode
   * with no role cannot prove the rule came from the user.
   */
  private route(candidate: SaveMemoryInput, episode: Episode): SaveMemoryInput {
    // ai_derived and qa_derived memories never auto-promote: they start in
    // session scope and earn a shared scope only through usage evidence
    // (the feedback path) - never through approval prompts
    const provenance = candidate.metadata?.provenance
    if (provenance === "ai_derived" || provenance === "qa_derived") return candidate
    const scope = scopeForType(candidate.type)
    if (scope === "session") return candidate
    // role gate: only an episode that explicitly recorded the user's voice
    // may seed a shared scope. An episode captured before roles existed
    // carries no provenance, and "unknown" means the adapter could not say
    // who spoke - both stay session-scoped instead of being silently
    // treated as the user's rule (measured: 45 of 61 noise memories on a
    // real store had no role at all, and harness instructions rode in
    // through the same hole).
    const role = episodeRole(episode)
    if (role !== "user") {
      this.storage.recordMetric("promote:blocked:role", 1)
      return candidate
    }
    const projectDir = projectDirOf(episode.metadata)
    // without project context there is nowhere project-scoped to put it
    if (scope === "project" && !projectDir) return candidate
    if (statementIssue(candidate.content)) {
      // promotion-gate outcome: a fragment stays session-scoped because a
      // shared scope is read by every later session
      this.storage.recordMetric("promote:blocked", 1)
      return candidate
    }
    const namespace = scope === "global" ? "global" : projectNamespace(projectDir!)
    // promotion-gate outcome: a durable statement reached a shared scope
    this.storage.recordMetric("promote:shared", 1)
    return {
      ...candidate,
      namespace,
      metadata: {
        ...candidate.metadata,
        scope,
        ...(projectDir ? { projectDir } : {}),
      },
    }
  }

  /**
   * Attach a Q&A pair to an assistant message when the previous user
   * message in the same session was a question. The check is cheap and
   * bounded: only the latest few message episodes of the session are
   * inspected, and the raw episode is never mutated.
   */
  private attachQaPair(episode: Episode): Episode {
    if (episode.kind !== "message") return episode
    const role = episodeRole(episode)
    if (role !== "assistant" && role !== "model") return episode
    if (!episode.sessionId) return episode
    const recent = this.storage.listEpisodes({
      sessionId: episode.sessionId,
      kind: "message",
      limit: 4,
    })
    const previousUser = recent.find(
      (e) =>
        e.id !== episode.id &&
        episodeRole(e) !== "assistant" &&
        episodeRole(e) !== "model" &&
        e.content.trim().length > 0,
    )
    if (!previousUser) return episode
    const question = previousUser.content.trim()
    // a question mark or a leading wh-word marks a question, in either language
    if (
      !/[?？]/.test(question) &&
      !/^(what|why|how|when|where|which|who|whose|是否|怎么|如何|什么|为什么|哪|谁)/i.test(question)
    ) {
      return episode
    }
    return {
      ...episode,
      metadata: {
        ...episode.metadata,
        qaPair: { question, answer: episode.content },
      },
    }
  }

  /**
   * Resolve an anaphoric correction against the latest user-stated decision
   * in the same session. The lookup is deliberately narrow: only decisions
   * produced by the user decision extractor qualify, so an AI-derived idea or
   * an unrelated hand-saved row cannot become the silent replacement target.
   */
  private attachDecisionContext(episode: Episode): Episode {
    if (episode.kind !== "message" || episodeRole(episode) !== "user") return episode
    if (!episode.sessionId || !ANAPHORIC_CORRECTION.test(episode.content)) return episode
    const previous = this.previousUserDecision(episode)
    if (!previous) return episode
    const topic = this.decisionTopic(previous)
    if (!topic) return episode
    return {
      ...episode,
      metadata: {
        ...episode.metadata,
        contextTopic: topic,
        contextFromMemoryId: previous.id,
        supersedes: previous.id,
        correction: "explicit-user",
      },
    }
  }

  private previousUserDecision(episode: Episode): Memory | null {
    const namespaces = [episode.namespace]
    const projectDir = projectDirOf(episode.metadata)
    if (projectDir) {
      const project = projectNamespace(projectDir)
      if (!namespaces.includes(project)) namespaces.push(project)
    }
    // Bounded like the Q&A history lookup; source checks below decide which
    // candidate actually carries user authority in this conversation.
    const candidates = this.storage.listMemories({ namespaces, types: ["decision"], limit: 8 })
    for (const memory of candidates) {
      if (!memory.tags.includes("auto:decision") || !memory.sourceEpisodeId) continue
      const source = this.storage.getEpisode(memory.sourceEpisodeId)
      if (
        source?.sessionId === episode.sessionId &&
        episodeRole(source) === "user" &&
        source.id !== episode.id
      ) {
        return memory
      }
    }
    return null
  }

  /** Extract "缓存层" from "缓存层使用 Valkey 作为默认方案" (and English peers). */
  private decisionTopic(memory: Memory): string | null {
    const text = (memory.summary ?? memory.content)
      .trim()
      .replace(/^user:\s*/i, "")
      .replace(/^(?:我们|咱们)?(?:决定|确定|采用|选择)\s*/, "")
    const match =
      /^(?<topic>[^，。；;\n]{2,40}?)(?:使用|采用|选用|改为|改用|换成|是|为|\bis\b|\buse[sd]?\b)/i.exec(
        text,
      )
    return match?.groups?.topic?.trim() || null
  }
}
