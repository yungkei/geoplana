import type { Memory } from "../types.js"

/**
 * Expiry for time-point memories (root-cause fix 2026-12-19).
 *
 * A decision that was true on the day it was written - "do NOT publish npm
 * yet" (2026-11-30), a roadmap claim about the next release - used to stay
 * in the store forever: the store has a conflict path for NEW memories
 * contradicting OLD ones, but nothing that re-checks an old memory against
 * changing reality. `superseded_by` was 0 across a real store for exactly
 * that reason.
 *
 * The mechanism is metadata.validUntil (epoch milliseconds or an ISO
 * date), set by whoever knows the deadline - the agent through
 * memory_update, or a human. Once the deadline passes, every recall
 * surface (search, the context ring, the session-start bundle) skips the
 * memory; nothing is deleted and an explicit memory_get still returns it.
 * `geoplana doctor --scan` flags memories that look like time-point claims
 * so the deadline can be set before the claim goes stale.
 */
export function validUntilOf(metadata: Record<string, unknown>): number | null {
  const value = metadata.validUntil
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/** has the memory's validUntil deadline passed? */
export function isExpired(memory: Memory, now = Date.now()): boolean {
  const until = validUntilOf(memory.metadata)
  return until !== null && until <= now
}
