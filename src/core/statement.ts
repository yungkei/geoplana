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
/**
 * Prose signal for error fragments: a run of two lowercase English words
 * ("failed with") or a CJK phrase long enough to be a clause. A single
 * lowercase word after a space is what every code line has, so it proved
 * too weak to distinguish a report from an excerpt.
 */
const PROSE_RUN = /\b[a-z]{2,}\s+[a-z]{2,}\b/
const CJK_RUN = /\p{Script=Han}{3,}/u
/** Code punctuation: pipes, type operators, shell vars, SQL wildcards. */
const CODE_PUNCT = /[|{};<>$%]|\?:|=>|::/u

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
 * Structural fragment check WITHOUT the length floor. This is the storage
 * gate for auto-extracted sentence-types: a broken shape (dangling end,
 * clause overrun, code punctuation, multi-line) is noise in ANY scope, but a
 * short complete CJK statement ("始终使用英文写注释", 9 chars) is not.
 * statementIssue's length>=12 floor is English-biased and would over-suppress
 * dense CJK, so the capture path uses this while promotion/scan keep the
 * stricter statementIssue.
 */
export function isFragmentary(raw: string): boolean {
  const text = cleanStatement(raw)
  if (raw.includes("\n")) return true
  if (DANGLING_END.test(text)) return true
  if (SYMBOL_END.test(text)) return true
  if (TRUNCATED_END.test(text)) return true
  if (CLAUSE_OVERRUN.test(text)) return true
  const words = text.match(WORD_CHAR)
  if (!words || words.length < 4) return true
  if (words.length / text.length < 0.5) return true
  return false
}

/** Does the text close more parens than it opens (a cut continuation)? */
function unbalancedParens(text: string): boolean {
  let depth = 0
  for (const ch of text) {
    if (ch === "(") depth++
    else if (ch === ")") {
      depth--
      if (depth < 0) return true
    }
  }
  return false
}

/**
 * Lighter gate for error fragments: a real failure report rather than a code
 * excerpt. Error text may legitimately be short, so the length requirement
 * is lower than for durable statements.
 *
 * A report reads like prose: it contains a run of two lowercase English
 * words or a CJK phrase of three or more characters. The older signal (any
 * lowercase word after a space) was too weak - every code line has one
 * ("Error?: string,", "Select-Object -First 30") - and let the measured
 * false positives through: SQL fragments ("Error|expected%"),
 * identifier sequences ("ErrorAction SilentlyContinue") and paren-cut
 * continuations ("errors) - the episode archive ...").
 */
export function isErrorFragment(raw: string): boolean {
  const text = cleanStatement(raw)
  if (text.length < 10) return false
  if (raw.includes("\n")) return false
  // escaped newlines: a serialized code excerpt, not a sentence
  if (text.includes("\\n") || text.includes("\\r")) return false
  if (CLAUSE_OVERRUN.test(text)) return false
  if (SYMBOL_END.test(text)) return false
  // code punctuation: pipes, type operators, shell variables, SQL LIKE
  // wildcards - a line carrying these reads as code, not as a report
  if (CODE_PUNCT.test(text)) return false
  // a continuation fragment that closes more parens than it opens
  if (unbalancedParens(text)) return false
  if (!PROSE_RUN.test(text) && !CJK_RUN.test(text)) return false
  return true
}
