import type { Storage } from "../storage/storage.js"
import type { Memory } from "../types.js"
import { episodeRole, isUserVoice } from "./extractors.js"
import { statementIssue } from "./statement.js"

/**
 * Why a memory must stay in its session scope, or null when it may be
 * shared.
 *
 * Two rules decide this, and they are the same rules the extractors and the
 * migration use:
 *
 * - provenance: only what the user said may become durable. The agent
 *   narrating its own work documents a task, it does not decide. An
 *   episode that recorded no role at all (captured before roles existed,
 *   or by an adapter that reports none) carries no provenance either, and
 *   neither does role "unknown" - both must not seed a shared scope.
 * - completeness: a fragment ("改为复制 |") is worse in a shared scope than
 *   in a session scope, because every later session reads the shared one.
 */
export function sharingBlock(storage: Storage, memory: Memory): string | null {
  const source = memory.sourceEpisodeId ? storage.getEpisode(memory.sourceEpisodeId) : null
  if (source) {
    const role = episodeRole(source)
    if (role === undefined) return "no-role"
    if (role === "unknown") return "unknown-role"
    if (!isUserVoice(source)) return "not-user-voice"
  }
  return statementIssue(memory.content)
}
