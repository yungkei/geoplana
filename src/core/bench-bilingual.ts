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
    // -- more Chinese targets (fictional) ----------------------------------
    {
      id: "zh7",
      type: "fact",
      lang: "zh",
      content: "支付回调的签名验证统一使用 HMAC-SHA256 算法",
    },
    {
      id: "zh8",
      type: "decision",
      lang: "zh",
      content: "生产环境日志级别统一用 info，禁止开 debug",
    },
    {
      id: "zh9",
      type: "instruction",
      lang: "zh",
      content: "数据库迁移必须走 CI 自动执行，禁止手动跑",
    },
    {
      id: "zh10",
      type: "instruction",
      lang: "zh",
      content: "发版前必须跑完整的端到端冒烟测试",
    },
    {
      id: "zh11",
      type: "fact",
      lang: "zh",
      content: "对象存储备份保留最近 30 天",
    },
    {
      id: "zh12",
      type: "decision",
      lang: "zh",
      content: "缓存穿透用布隆过滤器挡，禁止直接打数据库",
    },
    {
      id: "zh13",
      type: "fact",
      lang: "zh",
      content: "内部服务间调用走 gRPC，对外只提供 HTTP 接口",
    },
    {
      id: "zh14",
      type: "preference",
      lang: "zh",
      content: "代码评审里命名用完整单词，不用缩写",
    },
    {
      id: "zh15",
      type: "fact",
      lang: "zh",
      content: "定时任务连续失败 3 次会触发电话通知",
    },
    {
      id: "zh16",
      type: "decision",
      lang: "zh",
      content: "导出超过 10000 行的报表一律转异步，走队列下载",
    },
    {
      id: "zh17",
      type: "fact",
      lang: "zh",
      content: "用户头像统一裁成正方形，最大 512 像素",
    },
    {
      id: "zh18",
      type: "instruction",
      lang: "zh",
      content: "遇到数据库锁表先看慢查询日志，不要急着加索引",
    },
    {
      id: "zh19",
      type: "fact",
      lang: "zh",
      content: "搜索排序里新鲜度权重占 30%",
    },
    {
      id: "zh20",
      type: "decision",
      lang: "zh",
      content: "废弃的接口保留 2 个版本的兼容期后再下线",
    },
    // -- more English targets (fictional) ----------------------------------
    {
      id: "en7",
      type: "fact",
      lang: "en",
      content: "Password reset links expire after 30 minutes",
    },
    {
      id: "en8",
      type: "decision",
      lang: "en",
      content: "Background jobs run on a dedicated queue separate from web traffic",
    },
    {
      id: "en9",
      type: "instruction",
      lang: "en",
      content: "Always write migration tests before changing the schema",
    },
    {
      id: "en10",
      type: "fact",
      lang: "en",
      content: "The search index rebuilds every night at 2 in the morning",
    },
    {
      id: "en11",
      type: "preference",
      lang: "en",
      content: "Prefer JSON structured logs over free-form text lines",
    },
    {
      id: "en12",
      type: "fact",
      lang: "en",
      content: "File uploads are capped at 25 megabytes per request",
    },
    {
      id: "en13",
      type: "decision",
      lang: "en",
      content: "The mobile app ships weekly on Tuesdays",
    },
    {
      id: "en14",
      type: "fact",
      lang: "en",
      content: "Cache invalidation happens through the message bus, never by polling",
    },
    {
      id: "en15",
      type: "instruction",
      lang: "en",
      content: "Never log customer email addresses, even in debug mode",
    },
    {
      id: "en16",
      type: "fact",
      lang: "en",
      content: "The analytics pipeline keeps raw events for 90 days",
    },
    {
      id: "en17",
      type: "decision",
      lang: "en",
      content: "Third-party integrations sit behind a gateway with per-key quotas",
    },
    {
      id: "en18",
      type: "fact",
      lang: "en",
      content: "Database backups are restored into a scratch environment every month",
    },
    {
      id: "en19",
      type: "preference",
      lang: "en",
      content: "Prefer explicit timeouts over default ones on every outbound call",
    },
    {
      id: "en20",
      type: "fact",
      lang: "en",
      content: "The admin dashboard requires two-factor authentication for all accounts",
    },
    // -- more noise (topically adjacent, never the expected answer) ---------
    {
      id: "noise5",
      type: "context",
      lang: "zh",
      content: "昨天的报表导出任务跑到一半卡住了",
    },
    {
      id: "noise6",
      type: "context",
      lang: "en",
      content: "The billing page design review moved to thursday",
    },
    {
      id: "noise7",
      type: "context",
      lang: "zh",
      content: "测试环境的证书下个月到期，工单已经提了",
    },
    {
      id: "noise8",
      type: "context",
      lang: "en",
      content: "The nightly index job was delayed by fifteen minutes last night",
    },
    {
      id: "noise9",
      type: "context",
      lang: "zh",
      content: "新同事还没拿到代码仓库的权限",
    },
    {
      id: "noise10",
      type: "context",
      lang: "en",
      content: "Avatar uploads failed for three users during the morning",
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
    {
      id: "c11",
      expect: "en4",
      variants: {
        same: "which port serves the prometheus metrics",
        cross: "prometheus 指标从哪个端口导出",
        colloquial: "9090 端口吐的啥",
        paraphrase: "where does prometheus scrape metrics from",
      },
    },
    {
      id: "c12",
      expect: "en5",
      variants: {
        same: "do outgoing emails go through the notification queue",
        cross: "外发邮件是走队列还是同步发",
        colloquial: "邮件走队列不",
        paraphrase: "is email sent synchronously or via the queue",
      },
    },
    {
      id: "c13",
      expect: "zh7",
      variants: {
        same: "支付回调用什么签名算法",
        cross: "are payment callbacks verified with HMAC",
        colloquial: "回调是 HMAC 签的不",
        paraphrase: "支付回调统一采用哪个 HMAC 算法",
      },
    },
    {
      id: "c14",
      expect: "zh8",
      variants: {
        same: "生产环境日志级别开什么",
        cross: "is debug enabled in production logs",
        colloquial: "线上日志开的 debug 吗",
        paraphrase: "生产环境允许打开 debug 级别的日志吗",
      },
    },
    {
      id: "c15",
      expect: "zh9",
      variants: {
        same: "数据库迁移怎么执行",
        cross: "how are database migrations executed",
        colloquial: "迁移脚本能手动跑吗",
        paraphrase: "迁移脚本允许绕过 CI 手动执行吗",
      },
    },
    {
      id: "c16",
      expect: "zh10",
      variants: {
        same: "发版前要跑什么测试",
        cross: "which test must run before every release",
        colloquial: "发版前跑不跑冒烟",
        paraphrase: "每次发布前的强制测试是什么",
      },
    },
    {
      id: "c17",
      expect: "zh11",
      variants: {
        same: "对象存储备份留多久",
        cross: "are object storage backups kept for 30 days",
        colloquial: "备份能留 30 天不",
        paraphrase: "对象存储备份的保留周期是 30 天吗",
      },
    },
    {
      id: "c18",
      expect: "zh12",
      variants: {
        same: "缓存穿透怎么挡",
        cross: "how is cache penetration blocked",
        colloquial: "缓存被打穿了咋办",
        paraphrase: "对付缓存穿透用的是布隆过滤器吗",
      },
    },
    {
      id: "c19",
      expect: "zh13",
      variants: {
        same: "内部服务之间用什么协议调用",
        cross: "do internal services talk over gRPC",
        colloquial: "内部互调是 gRPC 吗",
        paraphrase: "对外只提供 HTTP 接口吗",
      },
    },
    {
      id: "c20",
      expect: "zh14",
      variants: {
        same: "代码评审里命名有什么要求",
        cross: "what naming rule applies in code reviews",
        colloquial: "命名能用缩写不",
        paraphrase: "评审时倾向于完整单词还是缩写",
      },
    },
    {
      id: "c21",
      expect: "zh15",
      variants: {
        same: "定时任务失败几次会打电话",
        cross: "do 3 consecutive failures trigger a phone call",
        colloquial: "失败 3 次就打电话？",
        paraphrase: "连续失败 3 次会电话通知吗",
      },
    },
    {
      id: "c22",
      expect: "zh16",
      variants: {
        same: "超过 10000 行的报表怎么导出",
        cross: "how are reports over 10000 rows exported",
        colloquial: "报表超 10000 行咋导",
        paraphrase: "10000 行以上的报表是异步导出吗",
      },
    },
    {
      id: "c23",
      expect: "zh17",
      variants: {
        same: "头像最大多少像素",
        cross: "are avatars capped at 512 pixels",
        colloquial: "头像不能超 512 吧",
        paraphrase: "头像会被裁成正方形并限制 512 像素吗",
      },
    },
    {
      id: "c24",
      expect: "zh18",
      variants: {
        same: "锁表了先查什么",
        cross: "what should be checked first when the database locks",
        colloquial: "锁表了还能直接加索引不",
        paraphrase: "遇到锁表应该先看慢查询日志还是先加索引",
      },
    },
    {
      id: "c25",
      expect: "zh19",
      variants: {
        same: "搜索排序里新鲜度占多少",
        cross: "does freshness hold a 30% weight in ranking",
        colloquial: "新鲜度是不是占 30%",
        paraphrase: "搜索结果的新鲜度权重是 30% 吗",
      },
    },
    {
      id: "c26",
      expect: "zh20",
      variants: {
        same: "废弃接口多久后下线",
        cross: "are deprecated APIs kept for 2 versions before removal",
        colloquial: "废弃接口留 2 版就关？",
        paraphrase: "接口废弃后还有 2 个版本的过渡期吗",
      },
    },
    {
      id: "c27",
      expect: "en7",
      variants: {
        same: "how long do password reset links stay valid",
        cross: "密码重置链接多久过期",
        colloquial: "密码重置链接 30 分钟内有效吧",
        paraphrase: "找回密码的链接是 30 分钟失效吗",
      },
    },
    {
      id: "c28",
      expect: "en8",
      variants: {
        same: "where do background jobs run",
        cross: "后台任务跑在单独的队列里吗",
        colloquial: "后台任务走独立队列不",
        paraphrase: "are background jobs isolated from web traffic",
      },
    },
    {
      id: "c29",
      expect: "en9",
      variants: {
        same: "should migration tests come before schema changes",
        cross: "改表结构之前要先写什么",
        colloquial: "动表结构前先写测试？",
        paraphrase: "schema changes require tests written first, right",
      },
    },
    {
      id: "c30",
      expect: "en10",
      variants: {
        same: "when does the search index rebuild",
        cross: "搜索索引凌晨 2 点重建吗",
        colloquial: "索引是不是 2 点重跑",
        paraphrase: "does the search index rebuild nightly",
      },
    },
    {
      id: "c31",
      expect: "en11",
      variants: {
        same: "are logs preferred in structured form",
        cross: "日志是不是优先用 JSON",
        colloquial: "日志用 JSON 不用纯文本？",
        paraphrase: "should log lines be structured JSON instead of plain text",
      },
    },
    {
      id: "c32",
      expect: "en12",
      variants: {
        same: "what is the file upload size limit",
        cross: "单文件上传上限是 25 MB 吧",
        colloquial: "上传最大 25 MB？",
        paraphrase: "每个请求最多允许上传 25 兆吗",
      },
    },
    {
      id: "c33",
      expect: "en13",
      variants: {
        same: "how often does the mobile app ship",
        cross: "移动端什么时候发版",
        colloquial: "app 每周几发",
        paraphrase: "mobile releases happen weekly on tuesdays, right",
      },
    },
    {
      id: "c34",
      expect: "en14",
      variants: {
        same: "how is cache invalidation triggered",
        cross: "缓存失效是怎么触发的",
        colloquial: "缓存咋刷新",
        paraphrase: "does cache invalidation poll or use the message bus",
      },
    },
    {
      id: "c35",
      expect: "en15",
      variants: {
        same: "should customer emails ever be logged",
        cross: "debug 模式下能记客户邮箱吗",
        colloquial: "连 debug 都不许记邮箱？",
        paraphrase: "logging customer email addresses is forbidden even in debug mode",
      },
    },
    {
      id: "c36",
      expect: "en16",
      variants: {
        same: "how long are raw analytics events kept",
        cross: "埋点原始事件保留 90 天吗",
        colloquial: "埋点留 90 天？",
        paraphrase: "raw events from the analytics pipeline live for 90 days",
      },
    },
    {
      id: "c37",
      expect: "en17",
      variants: {
        same: "how are third-party integrations limited",
        cross: "第三方集成按 key 配额限制吗",
        colloquial: "外部服务调用有配额不",
        paraphrase: "third-party calls go through a gateway with quotas, right",
      },
    },
    {
      id: "c38",
      expect: "en18",
      variants: {
        same: "how often are database backups restored",
        cross: "数据库备份多久恢复验证一次",
        colloquial: "数据库备份每月测一次？",
        paraphrase: "database backups are restored into a scratch environment monthly",
      },
    },
    {
      id: "c39",
      expect: "en19",
      variants: {
        same: "should outbound calls use explicit timeouts",
        cross: "外部调用要不要显式设置超时",
        colloquial: "外部请求别用默认超时？",
        paraphrase: "outbound requests prefer explicit timeouts over default ones",
      },
    },
    {
      id: "c40",
      expect: "en20",
      variants: {
        same: "does the admin dashboard require two-factor authentication",
        cross: "管理仪表盘必须两步验证吗",
        colloquial: "仪表盘账号都要两步验证？",
        paraphrase: "all accounts on the admin dashboard need 2FA",
      },
    },
  ],
}
