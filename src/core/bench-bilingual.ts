import type { MemoryType } from "../types.js"

// ---------------------------------------------------------------------------
// Bilingual benchmark dataset (docs/SELF-TUNING.md section 9a).
//
// Strategic goal: geoplana must beat comparable MCP memory products in the
// Chinese-language domain, measurably. This corpus is the ruler: memories
// are split roughly 50/50 Chinese/English, and every case carries four query
// variants - same-language, cross-language, colloquial Chinese, paraphrase.
//
// Fully synthetic and fictional: every statement describes a generic
// made-up project. Nothing here mirrors a real conversation, preference or
// rule of the author - fixtures must never carry personal content.
// Shipped in the package so the optimizer's bench guard (gate 3) can run it;
// the head-to-head harness that drives competitor APIs lives in docs/ and is
// local-only.
// ---------------------------------------------------------------------------

export interface BilingualMemory {
  id: string
  type: MemoryType
  content: string
  /** dominant language of the content */
  lang: "zh" | "en"
}

export interface BilingualCase {
  id: string
  /** the target memory */
  expect: string
  /** four query variants probing different recall paths */
  variants: {
    /** same language as the target, direct phrasing */
    same: string
    /** opposite language from the target */
    cross: string
    /** colloquial / abbreviated Chinese (the hard zh case) */
    colloquial: string
    /** reworded, same language as the target */
    paraphrase: string
  }
}

export interface BilingualDataset {
  memories: BilingualMemory[]
  cases: BilingualCase[]
}

export const BILINGUAL_DATASET: BilingualDataset = {
  memories: [
    // -- Chinese memories (fictional) --------------------------------------
    {
      id: "zh1",
      type: "decision",
      lang: "zh",
      content: "图片服务统一返回 WebP 格式，禁止直接下发 PNG 原图",
    },
    {
      id: "zh2",
      type: "instruction",
      lang: "zh",
      content: "灰度发布必须先观察一小时监控数据，确认无异常后再全量",
    },
    {
      id: "zh3",
      type: "fact",
      lang: "zh",
      content: "开放接口的限流默认值是每分钟一百次请求",
    },
    {
      id: "zh4",
      type: "fact",
      lang: "zh",
      content: "登录会话的有效期是七天，过期后需要重新登录",
    },
    {
      id: "zh5",
      type: "fact",
      lang: "zh",
      content: "报表服务使用的只读副本部署在亚太区域",
    },
    {
      id: "zh6",
      type: "decision",
      lang: "zh",
      content: "密钥统一存放在密钥管理服务里，绝不写进代码仓库",
    },
    // -- English memories (fictional) --------------------------------------
    {
      id: "en1",
      type: "fact",
      lang: "en",
      content: "Thumbnails are generated at three fixed widths on upload",
    },
    {
      id: "en2",
      type: "decision",
      lang: "en",
      content: "Webhook deliveries are retried with exponential backoff",
    },
    {
      id: "en3",
      type: "fact",
      lang: "en",
      content: "The staging database resets every Sunday night",
    },
    {
      id: "en4",
      type: "fact",
      lang: "en",
      content: "Metrics are exported in Prometheus format on port 9090",
    },
    {
      id: "en5",
      type: "instruction",
      lang: "en",
      content: "All outgoing email goes through the notification queue, never synchronously",
    },
    {
      id: "en6",
      type: "preference",
      lang: "en",
      content: "Feature flags default to off until someone enables them manually",
    },
    // -- noise (topically adjacent, never the expected answer) -------------
    {
      id: "noise1",
      type: "context",
      lang: "en",
      content: "Last Tuesday's pipeline run took fourteen minutes to finish",
    },
    {
      id: "noise2",
      type: "context",
      lang: "zh",
      content: "昨天下午的图片压缩任务跑得比平时慢一些",
    },
    {
      id: "noise3",
      type: "context",
      lang: "en",
      content: "The old image migration was parked during the previous sprint",
    },
    {
      id: "noise4",
      type: "context",
      lang: "zh",
      content: "连接池的默认值是十个连接，上周曾经调整过一次",
    },
  ],
  cases: [
    {
      id: "c1",
      expect: "zh1",
      variants: {
        same: "图片服务返回什么格式？",
        cross: "which image format does the service return",
        colloquial: "图片到底给啥格式？能直接给 PNG 不",
        paraphrase: "允许直接下发 PNG 原图吗",
      },
    },
    {
      id: "c2",
      expect: "zh2",
      variants: {
        same: "灰度发布后要观察多久？",
        cross: "how long should a canary release be watched",
        colloquial: "灰度发完能不能马上全量",
        paraphrase: "灰度全量前的监控观察要求是什么",
      },
    },
    {
      id: "c3",
      expect: "zh3",
      variants: {
        same: "开放接口的限流是多少？",
        cross: "what is the default rate limit for the public API",
        colloquial: "接口一分钟能调几次",
        paraphrase: "公开接口每分钟允许多少次调用",
      },
    },
    {
      id: "c4",
      expect: "zh4",
      variants: {
        same: "登录会话多久过期？",
        cross: "when does the login session expire",
        colloquial: "登录状态能管几天",
        paraphrase: "会话有效期是多久",
      },
    },
    {
      id: "c5",
      expect: "en1",
      variants: {
        same: "how many thumbnail widths are generated",
        cross: "缩略图生成几种宽度",
        colloquial: "缩略图切几个尺寸",
        paraphrase: "are thumbnails resized on upload",
      },
    },
    {
      id: "c6",
      expect: "en2",
      variants: {
        same: "how are failed webhook deliveries retried",
        cross: "webhook 投递失败怎么重试",
        colloquial: "回调失败会咋重发",
        paraphrase: "what backoff do webhook retries use",
      },
    },
    {
      id: "c7",
      expect: "en3",
      variants: {
        same: "when does the staging database reset",
        cross: "预发数据库什么时候重置",
        colloquial: "预发的库啥时候清空",
        paraphrase: "is the staging database wiped periodically",
      },
    },
    {
      id: "c8",
      expect: "zh5",
      variants: {
        same: "报表的只读副本在哪个区域？",
        cross: "which region hosts the reporting read replica",
        colloquial: "报表用的副本搁哪个区",
        paraphrase: "报表服务读的是哪个区域的副本",
      },
    },
    {
      id: "c9",
      expect: "zh6",
      variants: {
        same: "密钥应该存放在哪里？",
        cross: "where should secrets be stored",
        colloquial: "密钥能直接写代码里不",
        paraphrase: "允许把密钥提交到代码仓库吗",
      },
    },
    {
      id: "c10",
      expect: "en6",
      variants: {
        same: "what is the default state of a feature flag",
        cross: "功能开关默认是开还是关",
        colloquial: "新开关默认开着吗",
        paraphrase: "are feature flags enabled by default",
      },
    },
  ],
}
