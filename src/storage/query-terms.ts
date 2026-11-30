// ---------------------------------------------------------------------------
// Query tokenization shared by the storage layer (FTS query building) and the
// search layer (match-coverage scoring). One tokenizer, one stopword list, so
// both sides always agree on what a query "means".
// ---------------------------------------------------------------------------

const MIN_FTS_TERM_CHARS = 3 // trigram tokenizer cannot match shorter terms

/** maximum number of bigram LIKE terms per query (bounds the scan cost) */
const MAX_BIGRAM_TERMS = 32

/** maximum number of coverage units per query (bounds the scoring cost) */
const MAX_COVERAGE_TERMS = 48

/**
 * Chinese particles and verbs that carry grammar rather than meaning.
 * A bigram made of TWO of them ("能不", "的话") matches almost every
 * Chinese memory, so it is dropped from the LIKE branch: keeping it would
 * fill the supplementary branch with noise and blur the ranking.
 * One function character is enough to keep a word ("性能", "不要", "使用"),
 * so the rule only drops bigrams where BOTH characters are function words.
 */
const CJK_FUNCTION_CHARS = new Set([
  "的",
  "了",
  "着",
  "过",
  "和",
  "与",
  "或",
  "及",
  "在",
  "是",
  "我",
  "你",
  "他",
  "她",
  "它",
  "这",
  "那",
  "就",
  "也",
  "很",
  "更",
  "最",
  "再",
  "才",
  "只",
  "又",
  "还",
  "其",
  "此",
  "该",
  "些",
  "呢",
  "吗",
  "吧",
  "啊",
  "呀",
  "嘛",
  "哦",
  "嗯",
  "而",
  "且",
  "但",
  "因",
  "所",
  "如",
  "若",
  "等",
  "每",
  "各",
  "某",
  "让",
  "给",
  "把",
  "被",
  "从",
  "对",
  "由",
  "并",
  "然",
  "未",
  "已",
  "会",
  "能",
  "要",
  "说",
  "看",
  "去",
  "不",
])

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
  /**
   * two-character windows of spaceless scripts (matched via LIKE on the
   * storage side). They exist because the trigram index cannot match a
   * two-character word at all.
   */
  bigramTokens: string[]
  /**
   * the units match coverage is measured in: one per word-like piece of
   * the query (an English word, a Chinese two-character window).
   *
   * Coverage used to be measured over trigrams, which made a long Chinese
   * query dilute every document: the query "安装那条命令应该叫 install 还是
   * setup" produced seven Chinese grams plus two English words, so the
   * document that actually answered the question - matching "install" AND
   * "setup" - scored 2 of 9, barely above a document matching one word.
   */
  coverageTokens: string[]
}

/**
 * Split a term into runs of spaceless-script characters. Bigrams are only
 * generated inside one run, so a mixed term ("深色theme") yields the
 * Chinese window "深色" and never a window that straddles two scripts.
 */
function scriptRuns(chars: string[]): string[][] {
  const runs: string[][] = []
  let current: string[] = []
  for (const ch of chars) {
    if (SPACELESS_SCRIPT_PATTERN.test(ch)) {
      current.push(ch)
    } else {
      if (current.length >= 2) runs.push(current)
      current = []
    }
  }
  if (current.length >= 2) runs.push(current)
  return runs
}

/**
 * Every two-character window of a spaceless-script term, minus noise.
 *
 * Two-character windows are the one unit the trigram index can NEVER
 * match: FTS5's trigram tokenizer needs three characters, so a Chinese
 * two-character word ("路径", "诊断", "钩子") is invisible to it - no matter
 * how many three-character grams surround it.
 *
 * Measured on a real store: the query "写脚本的时候能不能直接用绝对路径"
 * produced grams 写绝对/绝对路/对路径 while the rule it needed contained
 * 文件路/件路径 - zero overlap, so the rule never entered the candidate
 * pool at any pool width. The concept table bridges the words it knows
 * about; these bigrams bridge every other one.
 *
 * They reach the storage layer as supplementary LIKE terms, which the
 * storage side already supports for short terms.
 */
function bigramsOf(term: string): string[] {
  const out: string[] = []
  for (const run of scriptRuns([...term])) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const a = run[i]!
      const b = run[i + 1]!
      if (CJK_FUNCTION_CHARS.has(a) && CJK_FUNCTION_CHARS.has(b)) continue
      out.push(a + b)
    }
  }
  return out
}

/**
 * Tokenize a free-text query. A query made only of stopwords falls back to
 * the raw terms so it still searches something.
 */
export function tokenizeQuery(query: string): QueryTokens {
  const ftsTokens: string[] = []
  const shortTokens: string[] = []
  const bigramTokens: string[] = []
  const coverageTokens: string[] = []
  const rawFtsTokens: string[] = []
  const rawShortTokens: string[] = []
  const bigramSeen = new Set<string>()
  const coverageSeen = new Set<string>()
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
      for (const bigram of bigramsOf(term)) {
        if (bigramSeen.has(bigram)) continue
        bigramSeen.add(bigram)
        bigramTokens.push(bigram)
      }
      // coverage is measured in word-like units, not trigrams
      for (const bigram of bigramsOf(term)) {
        if (coverageSeen.has(bigram)) continue
        coverageSeen.add(bigram)
        coverageTokens.push(bigram)
      }
    } else {
      rawFtsTokens.push(term)
      if (!FTS_STOPWORDS.has(term.toLowerCase())) {
        ftsTokens.push(term)
        coverageTokens.push(term)
      }
    }
  }
  const effectiveFts = ftsTokens.length > 0 ? ftsTokens : rawFtsTokens
  const effectiveShort =
    ftsTokens.length > 0 || shortTokens.length > 0 ? shortTokens : rawShortTokens
  // a standalone two-character term is already a LIKE term - do not repeat it
  const effectiveBigrams = bigramTokens
    .filter((b) => !effectiveShort.includes(b))
    .slice(0, MAX_BIGRAM_TERMS)
  return {
    ftsTokens: effectiveFts,
    shortTokens: effectiveShort,
    bigramTokens: effectiveBigrams,
    coverageTokens: coverageTokens.slice(0, MAX_COVERAGE_TERMS),
  }
}
