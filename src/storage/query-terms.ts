// ---------------------------------------------------------------------------
// Query tokenization shared by the storage layer (FTS query building) and the
// search layer (match-coverage scoring). One tokenizer, one stopword list, so
// both sides always agree on what a query "means".
// ---------------------------------------------------------------------------

const MIN_FTS_TERM_CHARS = 3 // trigram tokenizer cannot match shorter terms

/**
 * Scripts written without spaces between words need n-gram query expansion
 * (the trigram index matches exact substrings, so a long sentence as one
 * term would never match). Covers: CJK unified + ext-A + compat, Japanese
 * kana, Korean Hangul, Thai, Lao, Khmer, Myanmar.
 */
const SPACELESS_SCRIPT_PATTERN = /[㐀-䶿一-鿿豈-﫿぀-ゟ゠-ヿ가-힯ᄀ-ᅟ฀-๿ເ-໿က-ၟក-៹]/

/**
 * English stopwords carry no retrieval signal but match nearly every document
 * through the trigram index ("the" is a substring of "the", "other", ...).
 * Dropping them prevents false-positive hits driven purely by glue words, and
 * stops short articles ("an") from becoming mandatory LIKE filters.
 * CJK terms are unaffected (they are n-gram expanded, never in this list).
 */
export const FTS_STOPWORDS = new Set([
  "a",
  "an",
  "am",
  "are",
  "is",
  "it",
  "to",
  "in",
  "on",
  "of",
  "we",
  "he",
  "me",
  "my",
  "us",
  "do",
  "be",
  "by",
  "at",
  "or",
  "if",
  "as",
  "so",
  "up",
  "no",
  "go",
  "i",
  "the",
  "and",
  "for",
  "was",
  "were",
  "what",
  "why",
  "how",
  "did",
  "does",
  "with",
  "this",
  "that",
  "from",
  "have",
  "has",
  "not",
  "you",
  "your",
  "our",
  "who",
  "when",
  "where",
  "which",
  "can",
  "could",
  "should",
  "would",
  "will",
  "shall",
  "may",
  "might",
  "must",
  "about",
  "into",
  "over",
  "after",
  "before",
  "because",
  "but",
  "all",
  "any",
  "she",
  "her",
  "him",
  "his",
  "its",
  "they",
  "them",
  "their",
  "there",
  "here",
  "out",
  "off",
  "too",
  "very",
  "just",
  "tell",
  "give",
  "show",
  "let",
  "get",
  "got",
])

export function splitQueryTerms(query: string): string[] {
  return query
    .split(/[\s,，。、；;：:！!？?()（）[\]{}"']+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
}

export interface QueryTokens {
  /** effective match tokens (EN words + CJK 3-char grams, stopwords dropped) */
  ftsTokens: string[]
  /** short non-stopword terms (matched via LIKE on the storage side) */
  shortTokens: string[]
}

/**
 * Tokenize a free-text query. A query made only of stopwords falls back to
 * the raw terms so it still searches something.
 */
export function tokenizeQuery(query: string): QueryTokens {
  const ftsTokens: string[] = []
  const shortTokens: string[] = []
  const rawFtsTokens: string[] = []
  const rawShortTokens: string[] = []
  for (const term of splitQueryTerms(query)) {
    const chars = [...term]
    if (chars.length < MIN_FTS_TERM_CHARS) {
      rawShortTokens.push(term)
      if (!FTS_STOPWORDS.has(term.toLowerCase())) shortTokens.push(term)
      continue
    }
    if (SPACELESS_SCRIPT_PATTERN.test(term)) {
      const grams = new Set<string>()
      for (let i = 0; i + MIN_FTS_TERM_CHARS <= chars.length; i++) {
        grams.add(chars.slice(i, i + MIN_FTS_TERM_CHARS).join(""))
      }
      ftsTokens.push(...grams)
      rawFtsTokens.push(...grams)
    } else {
      rawFtsTokens.push(term)
      if (!FTS_STOPWORDS.has(term.toLowerCase())) ftsTokens.push(term)
    }
  }
  const effectiveFts = ftsTokens.length > 0 ? ftsTokens : rawFtsTokens
  const effectiveShort =
    ftsTokens.length > 0 || shortTokens.length > 0 ? shortTokens : rawShortTokens
  return { ftsTokens: effectiveFts, shortTokens: effectiveShort }
}
