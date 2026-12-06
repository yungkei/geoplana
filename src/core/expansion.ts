// ---------------------------------------------------------------------------
// Query expansion
//
// Why this exists: the intent classifier used to stop at a soft type boost,
// which only re-ranks candidates that were already retrieved. The measured
// failure mode was different - paraphrased, cross-language and morphological
// queries never entered the candidate pool at all (lexical miss), so no
// re-ranker could recover them. Expansion widens the FTS query with related
// surface forms BEFORE matching, which is the only layer that can fix that
// class of miss.
//
// Design constraints:
// - local and deterministic: a curated concept table plus intent-scoped
//   terms, no model, no network, no per-install tuning
// - the concept table is matching DATA (like the multilingual FTS
//   dictionary), English first, Chinese second, so both languages work
// - coverage scoring keeps using the ORIGINAL query tokens, so a document
//   that only matches expanded terms stays ranked below real matches
// ---------------------------------------------------------------------------

import { FTS_STOPWORDS, splitQueryTerms } from "../storage/query-terms.js"
import { classifyIntent, type RecallIntent } from "./intent.js"

export interface ExpandedQuery {
  /** query text handed to the storage layer (original + added terms) */
  text: string
  /** terms added by expansion */
  added: string[]
  /**
   * which original query term pulled in which added form. The learned-pairs
   * miner needs this mapping: when an expansion-rescued hit is later marked
   * used, the (source, target) pair gets corroborated - a bare `added` list
   * could not attribute the rescue to a specific pair.
   */
  pairs: Array<{ source: string; target: string }>
}

/**
 * Surface forms of one idea. A query term that matches any form pulls in
 * the other forms of that group (English variants, Chinese translations).
 */
const CONCEPT_GROUPS: string[][] = [
  [
    "compile",
    "compiler",
    "compilation",
    "build",
    "bundler",
    "bundle",
    "编译",
    "编译器",
    "编译步骤",
    "构建",
    "打包",
    "打包器",
    "构建工具",
  ],
  ["broken", "broke", "break", "failure", "failed", "fail", "错误", "失败", "故障", "崩溃"],
  ["upgrade", "upgraded", "upgrading", "update", "升级", "更新"],
  ["database", "db", "datastore", "数据库", "数据存储"],
  ["connection pool", "pool", "连接池", "连接池上限"],
  ["limit", "maximum", "max", "上限", "最大", "限制"],
  ["prepare", "setup", "set up", "install", "搭建", "准备", "安装", "配置"],
  ["local", "localhost", "本地"],
  ["machine", "environment", "host", "机器", "环境", "主机"],
  ["pull request", "pr", "merge request", "代码评审", "评审", "合并请求", "拉取请求"],
  ["review", "code review", "评审", "审查", "检查"],
  ["error handling", "错误处理", "异常处理"],
  ["cache", "caching", "缓存"],
  [
    "deploy",
    "deployment",
    "release",
    "releases",
    "ship",
    "ships",
    "shipping",
    "部署",
    "发布",
    "上线",
    "发版",
  ],
  ["timeout", "timed out", "timing out", "超时"],
  ["sync", "synchronize", "synchronization", "同步"],
  ["warehouse", "仓库", "数据仓库", "数仓"],
  ["pipeline", "流水线"],
  ["test", "testing", "tests", "测试"],
  ["config", "configuration", "settings", "配置", "设置"],
  [
    "prefer",
    "preference",
    "always",
    "never",
    "convention",
    "guideline",
    "style",
    "indent",
    "indentation",
    "偏好",
    "规范",
    "约定",
    "风格",
    "总是",
    "从不",
    "缩进",
  ],
  ["switch", "migrate", "migrated", "migrating", "migration", "migrations", "切换", "迁移"],
  ["chose", "choose", "chosen", "decision", "decided", "选择", "决定"],
  ["artifact", "产物", "制品"],
  ["commit", "commits", "commit message", "提交", "提交信息", "提交消息", "提交说明"],
  ["docker", "docker compose", "compose", "容器"],
  ["staging", "staging environment", "预发", "预发布"],
  ["region", "区域"],
  ["quota", "配额"],
  ["queue", "队列"],
  ["retry", "retries", "重试", "重发", "重传"],
  ["dashboard", "仪表盘", "看板"],
  ["billing", "计费", "账单"],
  ["event-driven", "事件驱动"],
  ["license", "许可证", "授权"],
  ["typecheck", "type check", "类型检查", "类型校验"],
  ["lint", "linter", "静态检查", "代码检查"],
  ["schema", "模式", "表结构"],
  ["chunk", "chunk splitting", "分包", "分块"],
  ["rate limit", "rate limiting", "限流", "速率限制"],
  ["analytics", "分析", "埋点"],
  ["reporting", "report", "报表", "报告"],
  ["read replica", "replica", "只读副本"],
  ["unpublish", "deprecate", "下架", "下掉", "撤包", "下线"],
  ["workflow", "流程", "工作流"],
  ["repository", "repo", "仓库", "代码库"],
  // The groups below exist because the concept table was missing exactly the
  // vocabulary that bridges a Chinese query to an English memory. Measured
  // on a real store: a Chinese question about whether secrets may live in
  // config files produced a candidate pool of ZERO against the English rule
  // that forbids it, and a Chinese question about absolute paths never
  // reached the matching rule either - the trigram tokenizer cannot match a
  // two-character word, so the 2-char forms below have to enter the query as
  // LIKE terms.
  [
    "path",
    "paths",
    "路径",
    "本地路径",
    "绝对路径",
    "文件路径",
    "absolute path",
    "local path",
    "file path",
    "directory",
    "目录",
  ],
  ["username", "usernames", "user name", "用户名", "本机用户名", "账户名", "账号"],
  ["temp", "temporary", "tmp", "临时", "临时文件", "temp file"],
  ["secret", "secrets", "token", "api key", "apikey", "密钥", "秘密", "凭据", "password", "密码"],
  ["branch", "branches", "分支"],
  ["tag", "tags", "标签", "版本标签"],
  ["memory", "memories", "记忆", "记忆库"],
  ["session", "sessions", "会话"],
  ["scope", "namespace", "作用域", "命名空间"],
  ["embedding", "embeddings", "向量", "语义检索", "semantic search"],
  ["benchmark", "bench", "基准", "基准测试", "回归测试", "regression"],
  ["ci", "持续集成"],
  ["changelog", "更新日志", "变更日志"],
  ["npm", "镜像", "包管理"],
  ["gitignore", "忽略文件"],
  ["plugin", "plugins", "插件", "扩展"],
  ["tab", "tabs", "标签页", "窗口"],
  ["approval", "确认", "批准", "许可"],
  ["idempotent", "幂等"],
  ["checksum", "hash", "校验", "哈希"],
  ["rollback", "回滚"],
  // Bilingual bridges for generic product vocabulary: a Chinese query about
  // image format, thumbnails, webhooks or feature flags produced no candidate
  // against the English memory that answers it (and vice versa). These are
  // ordinary software terms, the same gap as the path/secret groups above.
  ["image", "images", "picture", "图片", "图像", "格式", "format", "formats"],
  ["thumbnail", "thumbnails", "缩略图", "缩图", "width", "widths", "宽度", "尺寸"],
  ["webhook", "webhooks", "回调", "callback", "callbacks", "投递", "delivery", "deliveries"],
  [
    "feature flag",
    "feature flags",
    "flag",
    "flags",
    "功能开关",
    "特性开关",
    "开关",
    "toggle",
    "toggles",
  ],
  ["api", "apis", "接口", "开放接口", "公开接口", "rest api"],
  ["default", "defaults", "默认", "默认值"],
  // Round 1 additions from the 40-case corpus (docs/bench-report.ts): the
  // expanded corpus measured zero-hits and deep misses whose queries shared
  // no bridged vocabulary with the memory that answers them (c30 search
  // index rebuild, c33 mobile release, c38 backup restore, c27 password
  // reset, and the database lock/CI-migration cases). Generic software
  // vocabulary, same rule as the groups above: curated, additive, never
  // modified by evidence.
  ["search", "搜索", "检索"],
  ["index", "indexes", "索引"],
  ["rebuild", "重建"],
  ["backup", "backups", "备份"],
  ["restore", "restores", "restored", "恢复", "还原"],
  ["reset", "resets", "重置", "找回"],
  ["mobile", "移动端", "手机端"],
  ["month", "monthly", "每月", "个月"],
  ["email", "emails", "邮件", "邮箱"],
  ["avatar", "avatars", "头像"],
  ["minute", "minutes", "分钟"],
  ["morning", "凌晨", "早上", "早晨"],
  ["expire", "expires", "expired", "过期", "失效"],
  ["lock", "locks", "锁", "锁表"],
  ["check", "checks", "checked", "检查", "查看"],
]

/**
 * Intent-scoped additions: when the query clearly asks about failures,
 * setup, choices or conventions, pull in the category vocabulary too.
 * These are deliberately broad - they widen the pool, and the expansion-only
 * penalty keeps them below documents that match the literal query.
 */
const INTENT_TERMS: Record<RecallIntent, string[]> = {
  lookup: [],
  error: ["failure", "failed", "crash", "exception", "报错", "失败", "异常", "故障"],
  status: ["current", "progress", "ongoing", "latest", "目前", "进度", "状态", "下一步"],
  decision: ["chose", "chosen", "switched", "migrated", "decided", "选择", "决定", "切换"],
  preference: ["always", "never", "convention", "偏好", "规范", "约定", "总是", "从不"],
  procedure: ["setup", "configure", "install", "步骤", "配置", "安装", "搭建"],
}

const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/

function isCjk(text: string): boolean {
  return CJK_PATTERN.test(text)
}

/**
 * Light suffix normalization so regular morphology matches
 * (migrate/migrated/migrating -> migrat). Irregular forms stay in the
 * concept table explicitly (broke/broken).
 */
function stem(word: string): string {
  let w = word.toLowerCase()
  if (w.length > 5 && w.endsWith("ing")) w = w.slice(0, -3)
  else if (w.length > 4 && w.endsWith("ed")) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith("es")) w = w.slice(0, -2)
  else if (w.length > 3 && w.endsWith("s")) w = w.slice(0, -1)
  return w
}

function asciiMatches(term: string, form: string): boolean {
  if (form.includes(" ")) return false // multi-word forms match on the full query text
  if (stem(term) === stem(form)) return true
  // allow the query term to be a suffix/prefix variant of the form
  // (e.g. "compiler" vs "compile") but only on a word boundary
  return term.length >= 4 && form.length >= 4 && (form.startsWith(term) || term.startsWith(form))
}

function cjkMatches(term: string, form: string): boolean {
  if (form.length < 2) return false
  return term.includes(form) || (term.length >= 2 && form.includes(term))
}

/**
 * Distinct query-side concepts the content corroborates through bridged
 * forms. Counting raw matched terms over-credits synonyms of ONE concept
 * (deploy/release/releases all come from the single source form that
 * matched the Chinese word for "release"), which let an English memory
 * about release cadence outrank the literal target on a Chinese query.
 * One source form = one corroborated concept, regardless of how many of
 * its targets appear in the content.
 */
export function corroboratedSources(
  content: string,
  pairs: ReadonlyArray<{ source: string; target: string }>,
): number {
  const lower = content.toLowerCase()
  const covered = new Set<string>()
  for (const p of pairs) {
    if (!lower.includes(p.target.toLowerCase())) continue
    covered.add(p.source.toLowerCase())
  }
  return covered.size
}

/**
 * Expand a free-text query with concept synonyms and intent-scoped terms.
 * Deterministic and side-effect free: same query, same result.
 */
export function expandQuery(
  query: string,
  intent?: RecallIntent,
  learnedPairs?: ReadonlyArray<{ source: string; target: string }>,
): ExpandedQuery {
  const trimmed = query.trim()
  if (!trimmed) return { text: query, added: [], pairs: [] }
  const profile = intent ?? classifyIntent(trimmed).intent
  const lowerQuery = trimmed.toLowerCase()
  const terms = splitQueryTerms(trimmed)
  const added = new Set<string>()
  const pairs: Array<{ source: string; target: string }> = []

  const alreadyPresent = (form: string): boolean => {
    const f = form.toLowerCase()
    if (f.includes(" ")) return lowerQuery.includes(f)
    return terms.some((t) => t.toLowerCase() === f || stem(t) === stem(f))
  }

  for (const term of terms) {
    const lower = term.toLowerCase()
    for (const group of CONCEPT_GROUPS) {
      // the matched FORM is the pair source - the vocabulary the user
      // actually used ("密钥"), not the whole query term it appeared in.
      // A whole-query source would make the learned pair unusable: no later
      // query contains that exact string.
      const matchedForm = group.find((form) => {
        if (isCjk(form)) return cjkMatches(lower, form)
        // multi-word forms ("pull request") match against the query text -
        // term splitting never yields them as a single term
        if (form.includes(" ")) return lowerQuery.includes(form)
        return asciiMatches(lower, form)
      })
      if (!matchedForm) continue
      for (const form of group) {
        if (form === term.toLowerCase()) continue
        if (alreadyPresent(form)) continue
        if (FTS_STOPWORDS.has(form)) continue
        if (added.has(form)) continue
        added.add(form)
        pairs.push({ source: matchedForm, target: form })
      }
    }
  }

  // learned pairs (docs/SELF-TUNING.md §5): mined from expansion-rescued
  // hits that were later marked used. They are additive only - the curated
  // table above is never modified by the optimizer.
  if (learnedPairs) {
    for (const pair of learnedPairs) {
      const source = pair.source.toLowerCase()
      const matched = isCjk(pair.source)
        ? cjkMatches(lowerQuery, pair.source)
        : lowerQuery.includes(source)
      if (!matched) continue
      const target = pair.target
      if (alreadyPresent(target)) continue
      if (FTS_STOPWORDS.has(target)) continue
      if (added.has(target)) continue
      added.add(target)
      pairs.push({ source: pair.source, target })
    }
  }

  for (const term of INTENT_TERMS[profile]) {
    if (alreadyPresent(term)) continue
    if (FTS_STOPWORDS.has(term)) continue
    added.add(term)
  }

  if (added.size === 0) return { text: query, added: [], pairs: [] }
  return { text: `${trimmed} ${[...added].join(" ")}`, added: [...added], pairs }
}
