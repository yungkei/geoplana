/**
 * Quality gate for auto-extracted statements.
 *
 * The deterministic extractors match on keywords, so they also match
 * fragments of unrelated prose ("改为复制 |", "换成 `execSync`（走 shell）：").
 * A fragment that is promoted out of session scope is worse than one that is
 * not: the shared scope is read by every later session, so garbage there
 * crowds out real answers forever.
 *
 * A statement may only enter a shared scope when it reads like a complete,
 * self-contained sentence.
 */

/** Why a statement must not be shared. */
export type StatementIssue =
  | "too-short"
  | "multiline"
  | "dangling"
  | "truncated"
  | "clause-overrun"
  | "not-prose"

/** Ends with punctuation that signals an unfinished clause. */
const DANGLING_END = /[：:，,、;；|/>~…!！?？\-–—]$/u
/** Ends with a symbol (emoji, dingbat) - a quote or a bullet, not a sentence. */
const SYMBOL_END = /[\p{So}\p{Sk}\p{Cf}]$/u
/**
 * Ends with a function word: the sentence was cut off mid-thought
 * ("...until a later completion notification is added to ").
 */
const TRUNCATED_END =
  /\b(?:to|for|with|and|or|but|the|a|an|of|in|on|at|by|from|as|into|than|that|which|when|while|if|is|are|be|been|was|were)\s*$/i
/**
 * The match ran past the end of its clause. A dash introduces the next
 * thought; ") +" is a leftover from an edited list.
 */
const CLAUSE_OVERRUN = /——| -- |）\+|\)\+/u
const WORD_CHAR = /[\p{L}\p{N}]/gu
/** Prose signal: a lowercase word or a CJK phrase. */
const PROSE_SIGNAL = /(?:^|\s)[a-z]|\p{Script=Han}/u

/** Strip markdown emphasis and code markers, collapse whitespace. */
export function cleanStatement(text: string): string {
  return text
    .replace(/```+/g, " ")
    .replace(/\*\*/g, "")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

/**
 * The reason a statement must stay in session scope, or null when it is
 * safe to share.
 */
export function statementIssue(raw: string): StatementIssue | null {
  const text = cleanStatement(raw)
  if (text.length < 12) return "too-short"
  // multi-line = code excerpt or transcript fragment
  if (raw.includes("\n")) return "multiline"
  if (DANGLING_END.test(text)) return "dangling"
  if (SYMBOL_END.test(text)) return "dangling"
  if (TRUNCATED_END.test(text)) return "truncated"
  if (CLAUSE_OVERRUN.test(text)) return "clause-overrun"
  const words = text.match(WORD_CHAR)
  if (!words || words.length < 4) return "not-prose"
  // mostly punctuation is a fragment, not a statement
  if (words.length / text.length < 0.5) return "not-prose"
  return null
}

/** Is this statement complete enough to be shared across sessions? */
export function isDurableStatement(raw: string): boolean {
  return statementIssue(raw) === null
}

/**
 * Lighter gate for error fragments: a real failure report rather than a code
 * excerpt. Error text may legitimately be short, so the length requirement
 * is lower than for durable statements.
 *
 * A report reads like prose: it either contains a lowercase word or a CJK
 * phrase. A bare identifier ("ErrorAction SilentlyContinue", "Exception.
 * Message)") is code that happens to contain the word "error".
 */
export function isErrorFragment(raw: string): boolean {
  const text = cleanStatement(raw)
  if (text.length < 10) return false
  if (raw.includes("\n")) return false
  // escaped newlines: a serialized code excerpt, not a sentence
  if (text.includes("\\n") || text.includes("\\r")) return false
  if (CLAUSE_OVERRUN.test(text)) return false
  if (SYMBOL_END.test(text)) return false
  if (!PROSE_SIGNAL.test(text)) return false
  return true
}
