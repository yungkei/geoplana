import type { Episode, SaveMemoryInput } from "../types.js"
import { cleanStatement, isErrorFragment } from "./statement.js"

/**
 * Deterministic structured extractors (Compact-Bench: mechanical extraction
 * retains ~79% of recurring details vs ~16% for freeform LLM summaries).
 * Each returns zero or more memory candidates derived from a raw episode.
 */
export type Extractor = (episode: Episode) => SaveMemoryInput[]

/**
 * Roles whose text is the agent's own narration rather than the user's
 * words. The keyword patterns below match any sentence that contains
 * "decided" or "always" - including the agent documenting its own work
 * ("改为路径无关：...") and quoted documentation. Only what the user said
 * carries durable authority.
 */
const NON_USER_ROLES = new Set(["assistant", "tool", "system", "model"])

const ROLE_PREFIX = /^(user|assistant|tool|system|model|unknown):/i

/** The role that produced an episode, when the content carries one. */
export function episodeRole(episode: Episode): string | undefined {
  const meta = episode.metadata.role
  if (typeof meta === "string" && meta.trim()) return meta.trim().toLowerCase()
  const match = ROLE_PREFIX.exec(episode.content)
  return match?.[1]?.toLowerCase()
}

/**
 * Is this episode the user's own words? Episodes without role information
 * count as the user's: a direct capture carries no role, and refusing to
 * extract from it would silently disable the extractors.
 */
export function isUserVoice(episode: Episode): boolean {
  const role = episodeRole(episode)
  if (!role) return true
  return !NON_USER_ROLES.has(role)
}

const DECISION_PATTERN =
  /(?:决定|改用|采用|选择|改为|换成|不再?用|decided?|decide to|we'?ll use|switch(?:ed)? to|let's go with)[：:，,\s]?(?<what>[^\n。；;]{4,300})/gi

const ERROR_PATTERN = /(?<err>(?:error|failed|exception|错误|失败|报错)[^\n]{0,200})/gi

/**
 * Normalize a shell command for dedupe: volatile tokens (paths, long ids,
 * bare numbers) collapse to `#`, so repeated runs of the same logical
 * command merge into one memory instead of flooding the store. The raw
 * command stays losslessly in the episode archive.
 */
export function normalizeCommand(command: string): string {
  return command
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((token) => {
      if (/[/\\]/.test(token)) return "#" // path-like
      if (/^[0-9a-f]{8,}$/i.test(token)) return "#" // hash/id-like
      if (/^\d+(\.\d+)*$/.test(token)) return "#" // bare number / version
      return token
    })
    .join(" ")
}

/** tool_event: files touched / commands run / failures, from metadata. */
export const toolEventExtractor: Extractor = (episode) => {
  if (episode.kind !== "tool_event") return []
  const meta = episode.metadata as {
    tool?: string
    files?: string[]
    command?: string
    error?: string
  }
  const out: SaveMemoryInput[] = []
  const base = {
    namespace: episode.namespace,
    sourceEpisodeId: episode.id,
    metadata: { agent: episode.metadata.agent, sessionId: episode.sessionId },
  }
  if (meta.files && meta.files.length > 0) {
    out.push({
      ...base,
      type: "fact",
      content: `Files changed (${meta.tool ?? "edit"}): ${meta.files.join(", ")}`,
      summary: `${meta.files.length} file(s) changed`,
      tags: ["auto:files"],
      importance: 0.4,
    })
  }
  if (meta.command) {
    out.push({
      ...base,
      type: "fact",
      content: `Command executed: ${meta.command}`,
      tags: ["auto:command"],
      importance: 0.3,
      metadata: {
        ...base.metadata,
        // volatile args collapse so reruns merge instead of duplicating
        dedupeKey: normalizeCommand(meta.command),
      },
    })
  }
  if (meta.error) {
    out.push({
      ...base,
      type: "error",
      content: `${meta.tool ?? "tool"} failed: ${meta.error}`,
      tags: ["auto:error"],
      importance: 0.6,
    })
  }
  return out
}

/** message: decision statements expressed in natural language. */
export const decisionExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  if (!isUserVoice(episode)) return []
  const out: SaveMemoryInput[] = []
  DECISION_PATTERN.lastIndex = 0
  let match = DECISION_PATTERN.exec(episode.content)
  while (match !== null) {
    const what = match.groups?.what?.trim()
    if (what && what.length >= 4) {
      out.push({
        namespace: episode.namespace,
        type: "decision",
        // markdown emphasis and code markers are stripped: the statement is
        // stored as plain prose, so it reads the same in every surface
        content: cleanStatement(match[0].trim()),
        summary: what.slice(0, 80),
        tags: ["auto:decision"],
        importance: 0.7,
        sourceEpisodeId: episode.id,
        metadata: { sessionId: episode.sessionId },
      })
    }
    match = DECISION_PATTERN.exec(episode.content)
  }
  return out
}

/**
 * message/tool_event: errors worth remembering as lessons.
 *
 * Only single-line reports are kept. Prose that merely mentions the word
 * "error" - a code excerpt, a stack trace quoted in a message - matches the
 * pattern but says nothing worth remembering.
 */
export const errorExtractor: Extractor = (episode) => {
  if (episode.kind === "compaction_snapshot") return []
  if (!isUserVoice(episode)) return []
  const out: SaveMemoryInput[] = []
  ERROR_PATTERN.lastIndex = 0
  const match = ERROR_PATTERN.exec(episode.content)
  const err = match?.groups?.err?.trim()
  if (err && isErrorFragment(err)) {
    out.push({
      namespace: episode.namespace,
      type: "error",
      content: cleanStatement(err).slice(0, 300),
      tags: ["auto:error"],
      importance: 0.55,
      sourceEpisodeId: episode.id,
      metadata: { sessionId: episode.sessionId },
    })
  }
  return out
}

/** message: preference/instruction statements worth obeying long-term. */
const PREFERENCE_PATTERN =
  /(?<rule>(?:请)?(?:始终|总是|一直保持|以后都要|不要(?:再)?|别|避免|必须|禁止|优先)[^\n。；;]{2,200}|(?:always|never|prefer(?:red)?|avoid|must not|do not|don'?t|keep using|stick to)\b[^\n.;]{2,200})/gi

export const preferenceExtractor: Extractor = (episode) => {
  if (episode.kind !== "message") return []
  if (!isUserVoice(episode)) return []
  const out: SaveMemoryInput[] = []
  PREFERENCE_PATTERN.lastIndex = 0
  let match = PREFERENCE_PATTERN.exec(episode.content)
  while (match !== null) {
    const rule = match.groups?.rule?.trim()
    if (rule && rule.length >= 4) {
      out.push({
        namespace: episode.namespace,
        type: "preference",
        content: cleanStatement(rule),
        summary: rule.slice(0, 80),
        tags: ["auto:preference"],
        importance: 0.65,
        sourceEpisodeId: episode.id,
        metadata: { sessionId: episode.sessionId },
      })
    }
    match = PREFERENCE_PATTERN.exec(episode.content)
  }
  return out
}

/** compaction_snapshot: index the snapshot as a context memory. */
export const compactionExtractor: Extractor = (episode) => {
  if (episode.kind !== "compaction_snapshot") return []
  const tokens = episode.metadata.tokens
  return [
    {
      namespace: episode.namespace,
      type: "context",
      content: `Compaction snapshot (session ${episode.sessionId ?? "?"}${
        typeof tokens === "number" ? `, ~${tokens} tokens` : ""
      }). Full transcript archived in episode ${episode.id}.`,
      summary: "Full pre-compaction conversation archived losslessly",
      tags: ["auto:compaction"],
      importance: 0.6,
      sourceEpisodeId: episode.id,
      metadata: { sessionId: episode.sessionId },
    },
  ]
}

export const DEFAULT_EXTRACTORS: Extractor[] = [
  toolEventExtractor,
  decisionExtractor,
  preferenceExtractor,
  errorExtractor,
  compactionExtractor,
]
