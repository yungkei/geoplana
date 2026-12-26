# Geoplana

<p align="center">
  <strong>通用 AI 外置记忆体</strong><br>
  <em>双层存储 · 无损归档 · 压缩抢救 · 跨 agent 持久记忆</em>
</p>

<p align="center">
  <a href="README.md">English</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@yungkei/geoplana"><img src="https://img.shields.io/npm/v/%40yungkei%2Fgeoplana?style=flat&label=npm" alt="npm version"></a>
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat" alt="license">
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat&logo=node.js" alt="node version">
  <img src="https://img.shields.io/badge/types-TypeScript-blue?style=flat&logo=typescript" alt="typescript">
</p>

---

像涡虫（geoplana）一样：即使上下文被"切断"——上下文压缩、会话结束、模型切换——记忆也能完整再生。为 opencode、claude code 等 AI coding agent 提供本地持久记忆。

## 为什么选择 geoplana？

**你的 agent 的记忆有两个断点。**
一是**会话内**：上下文塞满时，agent 把历史压缩成 LLM 摘要——研究（[Compact-Bench](https://arxiv.org/abs/2610.31710)）表明，LLM 摘要最多只保留 **~16%** 的结构化细节（后续请求中还会再出现的那些）。二是**会话间**：会话一结束，没写下来的东西全部消失。geoplana 把两个断点都接上：

- **压缩前**，完整对话快照无损归档——没有任何内容被"摘要"掉。独立研究中，"纯文本日志 + 检索"方案的召回准确率达 **95–97%**，而有损基线最高只有 **21%**（[GrepMem](https://arxiv.org/abs/2611.25123)）
- **结构化提取**（确定性规则，而非 LLM 摘要）额外提炼值得保留的细节：同一 Compact-Bench 研究中，纯机械提取保留了约 **79%** 的此类结构化细节——路径、提交 ID、错误类型、URL、配置项——而 LLM 摘要约 16%（约 **5 倍**）
- **跨会话、跨 agent**：同一份记忆跟着你从 opencode 到 claude code 到任何 MCP 兼容 agent，切换模型也不丢

**为承载多年记忆而建，值得信赖。**

- **本地优先、隐私可控**：单个 SQLite 文件，零云端依赖；`<private>` 内容永不落盘
- **任意语言可检索**：中、日、韩、泰、俄、阿拉伯等语言的全文检索真正可用
- **存储自管理**：热/温/冷三层（gzip 压缩后体积约为原来的 25%）、容量配额、遗忘曲线淘汰——常用的记忆永不衰减
- **你拍板，不是 AI 拍板**：冲突记忆只标注提醒，由你裁决（`memory_resolve`），绝不静默合并或删除
- **规则也留得住**：一项研究发现，第一次压缩摘要就会丢掉约 **1/3** 的任务约束，真实用户会话中"该如何工作、不该做什么"的规则被丢弃的频率约为"要做什么"规格的 **6 倍**（[Salle et al., 2026](https://arxiv.org/abs/2610.31778)）——geoplana 把这类规则作为 pinned 记忆跨会话保留
- **升级天然安全**：只增不毁的 schema 迁移、迁移前自动备份、旧版本会拒绝写入更新的数据库，避免损坏数据

**几分钟接入。** 一条命令接入 claude code（纯配置）或 opencode（薄 shim），也可以作为带类型的 npm 库嵌入你自己的 agent。

## 功能

- **双层存储**：提炼记忆（memories）+ 无损原始归档（episodes），SQLite + FTS5 多语言全文检索（中/日/韩/泰/俄/阿拉伯等），本地零依赖
- **本地查询扩展**：改写、跨语言、形态变体的查询同样能命中——内置中英概念表 + 意图相关词在匹配前扩展查询（不依赖模型、不联网）；中文两字词也能命中，字面命中始终排在仅扩展命中之上
- **自动捕获**：用户明确表达的决策、偏好与错误按确定性规则结构化提取；工具活动只留在无损原始归档里；`<private>` 内容永不落盘
- **压缩抢救**：agent 上下文压缩前，完整对话快照自动归档
- **生命周期管理**：热/温/冷三层留存（gzip 压缩 + 归档导出）、存储配额、遗忘曲线淘汰，以及 GC 清理活动日志记忆
- **基于证据的召回质量**：每次搜索都会记录查询日志（查询、完整搜索输入、评分参数快照、命中分数、扩展 provenance、带分支与 scope 标签的命中），结局会回写到找出它的那条查询命中上；`memory_stats` 输出零命中率、按查询的使用/无用率与标注覆盖率、LIKE/扩展贡献、scope 命中占比、按类型的价值统计（被读过且评为有用的决策数）、抽取与冲突消解计数、GC 活动与噪音审计（D0-D3）
- **使用保障**：`geoplana setup` 向 agent 指令文件（AGENTS.md / CLAUDE.md）写入记忆协议，告诉它何时检索、何时保存、冲突如何处理
- **冲突决策**：`memory_save` 发现相似记忆时返回 `conflicts` 而非静默覆盖；agent 向用户确认后调用 `memory_resolve`（keep-new / keep-old / keep-both）
- **MCP 工具**：`memory_save` / `memory_search` / `memory_get` / `memory_update` / `memory_delete` / `memory_list` / `memory_capture` / `memory_context` / `memory_resolve` / `memory_feedback` / `memory_stats` / `memory_consolidate` / `memory_apply`

## 安装

```bash
npm install -g @yungkei/geoplana
```

数据存于 `~/.geoplana/geoplana.db`（环境变量 `GEOPLANA_HOME` 可覆盖）。

开发 geoplana 本身：

```bash
git clone https://github.com/yungkei/geoplana.git
cd geoplana
npm install
npm run build
npm link        # 使 geoplana 命令全局可用
```

## 快速开始

### 接入 claude code（纯配置，零代码）

```bash
geoplana setup claude-code
```

自动写入 `~/.claude/settings.json` hooks：会话开始注入记忆 → 每轮捕获 → 压缩前快照抢救。

### 接入 opencode（桥接 shim）

```bash
geoplana setup opencode
```

复制 shim 插件到 `~/.config/opencode/plugins/`，并在 `opencode.json` 中注册 MCP 服务（其余设置保持不变）：

```json
{ "mcp": { "geoplana": { "type": "local", "command": ["geoplana", "mcp"] } } }
```

shim 是双代同体的 —— 同一个文件在加载时自动适配 opencode **V1**（≥1.16.2）与 **V2** 两套插件 API，无需按版本选择产物。`setup` 会检测本机安装的 opencode 世代并报告兼容性。

`setup` 还会把当前构建的指纹写入该服务条目。MCP 服务是长驻进程，升级后正在运行的那个仍会继续跑旧代码；指纹让 opencode 重启它、换上新构建。每次升级后重跑一次 `geoplana setup opencode`（在 opencode 里 `/reload` 也可以）。`geoplana doctor` 打印已安装的构建，`memory_stats` 报告运行中服务启动时的构建 —— 两者不一致就说明服务是旧的。

### 接入任意 MCP agent

```json
{
  "mcpServers": {
    "geoplana": { "command": "geoplana", "args": ["mcp"] }
  }
}
```

不做全局安装的话，直接跑已发布的包：

```json
{
  "mcpServers": {
    "geoplana": { "command": "npx", "args": ["-y", "@yungkei/geoplana", "mcp"] }
  }
}
```

## CLI

```bash
# 记忆（提炼层）
geoplana save --namespace global --type decision --content "使用 Valkey 缓存" --importance 0.9
geoplana search "缓存方案" [--namespace a,b] [--limit 20]
geoplana list [--namespace a,b] [--type decision]      # 别名: ls
geoplana get <id> / update <id> / delete <id> [--dry-run]   # 别名: view / rm
geoplana resolve --new-id x --old-id y --action keep-new

# scope 与原始归档
geoplana context --namespace global,project:/repo
geoplana capture --namespace session:abc --kind message --content "..." --session-id abc
geoplana episodes list [--session s1] [--kind note]    # 浏览无损归档层
geoplana episodes get <id>                             # 压缩记录读取时透明解压

# 备份与 scope 重归
geoplana export --output backup.jsonl.gz [--layer all] # 版本化备份
geoplana import backup.jsonl.gz [--dry-run]            # 已存在的 id 自动跳过
geoplana rescope [--dry-run]   # 把既有记忆重新归到共享 scope（别名: migrate；不是 schema 迁移）

# 观测：stats = 聚合体检，timeline = 逐条决策下钻，flow = 单会话因果
geoplana stats            # 存储用量、记忆类型分布、namespace 分布
geoplana stats --perf     # 另附各事件的延迟分位数与结果计数器
geoplana stats --perf --event search,hook:recall:hits   # 只看指定指标事件
geoplana report [--type timeline] [--days 30] [--json] [--html [--view dev]]   # 决策是否真的被召回、是否有用
geoplana report --type flow [--session id] [--json] [--html]   # 会话因果：召回触发点、决策影响与纠偏

# 维护与集成
geoplana gc [--dry-run]   # 留存清理：压缩/导出/淘汰
geoplana autotune         # 自迭代优化器：默认只出 dry-run 报告，--no-dry-run 才应用（别名: optimizer）
geoplana autotune --reset # 所有参数恢复默认（可审计，不删任何数据）
geoplana doctor           # schema 版本与完整性检查
geoplana doctor --scan    # 另附：按现行规则回扫存量记忆，报告过期/噪声项
geoplana mcp              # 以 stdio 启动 MCP server
geoplana hook <event>     # 通用 hook 处理器（agent 钩子调用）
```

## 记忆的 scope

每条记忆都归属一个 scope，scope 决定谁读得到它。

| scope | namespace | 可见范围 | 内容 |
|---|---|---|---|
| global | `global` | 所有项目与会话 | 关于"怎么做"的规定 |
| project | `project:<path>` | 该仓库的所有会话 | 决策与偏好 |
| session | `session:<id>` | 仅该会话 | 执行过的命令、改过的文件、快照 |

一个会话读取 global + 自己所在的项目 + 自己。

自动抽取按"是否应当跨会话存活"来路由：

- 用户说出的**决策与偏好**进入 project scope
- **明确规定**（instruction）进入 global scope
- **事实、错误与上下文**留在 session scope —— 那是活动流水账，不是共享知识

两条规则保证共享 scope 不被污染：

- 只有**完整语句**才会被提升。半截话（"改为复制 |"）留在 session scope，因为共享 scope 会被之后每个会话读取
- 只有**用户自己的话**才会被提升。agent 复述自己的工作（"改为路径无关：..."）是在记录任务，不是在做决定

项目路径会做归一化（`D:\repo` 与 `D:/repo` 是同一个 namespace），每次捕获都会把项目目录记录到 episode 上。

`geoplana rescope`（别名 `migrate`）把同样的规则应用到规则出现之前捕获的记忆：提升合格的语句、归一化 project namespace，并报告每一条被跳过的记忆及其原因。它不会删除任何东西。

```bash
geoplana rescope --dry-run   # 预览
geoplana rescope             # 执行
```

`geoplana stats` 会输出 `durableScope`：

- `shared` —— 位于 global 或 project scope 的持久记忆，之后每个会话都读得到
- `locked` —— 符合共享条件却仍留在 session scope 的持久记忆，也就是 `geoplana rescope` 会搬走的那部分积压
- `sessionOnly` —— 仍留在 session scope 的全部持久记忆，含那些本就不该共享的片段

## 配置

`~/.geoplana/config.json`（全部可选，有默认值）：

```json
{
  "dbPath": "~/.geoplana/geoplana.db",
  "embedding": { "provider": "none" },
  "capture": { "maxExtractChars": 20000, "extractionMode": "off", "aiDerived": false, "qaDerived": false },
  "recall": { "intent": true, "expansion": true, "limit": 3, "ruleBudget": 1, "minCoverage": 0.2, "minBridge": 2, "implicitCredit": true },
  "optimizer": { "enabled": false, "windowDays": 30 },
  "retention": {
    "hotDays": 30,
    "snapshotHotDays": 90,
    "coldDays": 365,
    "evictThreshold": 0.02,
    "protectRecentDays": 14,
    "maxStorageMb": 500,
    "autoGc": true
  }
}
```

| 配置项            | 说明                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------- |
| `recall.intent`   | 对召回提示做意图识别（关键词启发式，无 LLM），并对匹配的记忆类型做加权；`false` 关闭加权 |
| `recall.expansion` | 用概念同义词与意图相关词扩展检索查询（本地，无模型）；`false` 关闭扩展                |
| `recall.limit`    | 每次召回注入返回的记忆条数                                                            |
| `recall.channelSeparation` | 为硬规则（`instruction`）保留独立小预算，避免规则与上下文证据互相挤占（默认 `true`） |
| `recall.ruleBudget` | 每次召回最多注入的规则条数（默认 `1`，范围 0-5）                                      |
| `recall.minCoverage` | 绝对证据下限：直接命中至少覆盖的查询内容词比例（默认 `0.2`，范围 0-1）；不靠与最高分的相对比例放行弱命中 |
| `recall.minBridge` | 纯跨语言扩展命中注入所需的最低概念桥接互证数（默认 `2`，范围 1-6）          |
| `recall.implicitCredit` | 追踪注入后是否被使用，对反复被召回却不用的情景性记忆做软冷却；规则（`instruction`/`preference`）与 pinned 永不冷却（默认 `true`） |
| `recall.ignoreWindowTurns` | 一次注入在几个用户回合内被使用才算有效，否则记为一次忽略（默认 `1`，范围 1-10）       |
| `recall.cooldownInjections` | 连续忽略多少次后触发冷却（默认 `3`，范围 1-20）                                     |
| `recall.cooldownTurns` | 冷却持续多少个召回周期后恢复候选资格（默认 `5`，范围 1-50）；显式 useful 反馈立即恢复 |
| `recall.queryContextualization` | 对含指代词的问题（"那个方案…"）用近期会话实体补全检索；明确的新话题原样检索（默认 `true`） |
| `recall.contextWindowTurns` | 提取背景实体所参考的近期用户消息条数（默认 `4`，范围 1-10）                          |
| `recall.maxContextTerms` | 指代类查询最多补入的背景实体词个数（默认 `6`，范围 1-16）                            |
| `recall.sessionStartRecentLimit` | 自动 `session-start` 注入中非 pinned 近期记忆的最大条数（pinned 仍注入；默认 `5`，范围 0-20；显式调 `memory_context` 不受影响） |
| `recall.contextFitBoost` | 已通过证据门候选之间的有界背景贴合倾斜（也决定同 `slotKey` 竞争胜者；默认 `0.15`，范围 0-0.3） |
| `recall.notice`   | 召回命中时向 stderr 打一行提示（默认 `false`，可直观看到中间件在工作）              |
| `optimizer.enabled` | MCP server 启动时自动跑自迭代优化器（默认关闭；`geoplana autotune` 可手动执行）       |
| `optimizer.windowDays` | 优化器回放证据的窗口天数                                                       |
| `hotDays`        | episodes 原文可检索的热窗口天数                       |
| `coldDays`       | 压缩层保留天数，`-1` = 永久留存，`0` = 压缩后立即导出 |
| `maxStorageMb`   | DB 体积配额，超限自动升级清理                         |
| `evictThreshold` | 遗忘曲线淘汰阈值（pinned 记忆永不淘汰）               |
| `autoGc`         | MCP server 启动时自动执行 GC                          |
| `metrics.queryLog` | 把每次搜索记录为证据（查询、namespace、带分支标签的命中），供召回质量报告使用；`false` 关闭 |
| `capture.extractionMode` | `off`（默认）在捕获时运行确定性关键词提取器；`host` 只无损归档 episode，语义写入交给宿主模型通过 `memory_consolidate` / `memory_apply` 巩固（UMP 两工具流：模型提议 `ADD`/`UPDATE`/`SUPERSEDE`/`NOOP`，验证器检查出处存在、原文锚点子串、角色、状态与 `batchId` 幂等） |
| `capture.aiDerived` | 可选开启（默认 `false`）：从助手发言用关键词触发词提取决策进 session。默认关闭，因为关键词同样会命中举例与叙述残句 |
| `capture.qaDerived` | 可选开启（默认 `false`）：把用户提问与随后的助手回答配成 session 事实（仅限 user 角色、一问最多一答；系统通知不参与配对） |

环境变量：`GEOPLANA_HOME`（数据目录）、`GEOPLANA_CMD`（agent shim 调用的命令路径）、`GEOPLANA_RECALL=0`（关闭 opencode 每轮自动召回；默认开启）、`GEOPLANA_DEBUG=1`（调试日志）。混合检索（选择加入）：`GEOPLANA_EMBED=1` 开启向量召回与词法池融合，`GEOPLANA_EMBED_MODEL`（默认 `bge-m3`）与 `GEOPLANA_EMBED_URL`（默认 `http://127.0.0.1:11434`）指定本地 Ollama embedding 模型与端点；端点不可用时检索自动降级为纯词法。

## 作为库使用

geoplana 也是 npm 包（`@yungkei/geoplana`），第三方程序可直接依赖调用：

```bash
npm install @yungkei/geoplana
```

```ts
import { Geoplana, createStorage, createMemoryStorage } from "@yungkei/geoplana"

const geoplana = new Geoplana(createStorage("/path/to/geoplana.db"))

geoplana.memories.save({ namespace: "global", type: "decision", content: "使用 Valkey 缓存" })
const hits = geoplana.search.search({ query: "缓存", includeEpisodes: false })
const bundle = geoplana.context.build({ namespaces: ["global"] })

geoplana.close()
```

全部核心服务均有类型导出：`memories` / `search` / `capture` / `context` / `retention`。如需自定义存储引擎，实现 `Storage` 接口并传入 `Geoplana` 构造函数即可。

## 质量评测

### 召回质量（双语基准）

自建双语基准，同一台机器本地运行：50 条人工构造的测试记忆，40 个用例 x 4 种查询变体 = 160 次查询。geoplana 默认运行自己的确定性检索——不使用 embedding 模型、没有 LLM 抽取环节——第一行就是开箱即用的检索表现。hybrid 行是选择加入的向量召回与词法池融合（RRF，倒数排名融合）：通过 `GEOPLANA_EMBED=1` 使用本地 Ollama embedding 模型（本次运行 bge-m3），同一语料、同一公式、同一次运行一张表。

recall@k 是"期望记忆出现在前 k 个结果中的查询占比"（前 k 中命中任一条期望记忆即计为命中）。四个变体列均为 recall@1；右侧总体列分别给出 k = 1、3、5、10。四种变体探测不同的查询风格：*同语言*用记忆写入的语言提问，*跨语言*用另一种语言提问，*中文口语*用口语化中文提问，*改写*换一种说法问原问题。语料为人工构造的测试数据（非真实用户内容），所有数字均为实际运行测得，非估算。

| 系统 | 同语言 | 跨语言 | 中文口语 | 改写 | 总 recall@1 | 总 recall@3 | 总 recall@5 | 总 recall@10 |
|---|---|---|---|---|---|---|---|---|
| geoplana | 100.0 | 77.5 | 82.5 | 92.5 | 88.1 | 96.9 | 98.8 | 100.0 |
| geoplana (hybrid) | 100.0 | 77.5 | 82.5 | 95.0 | 88.8 | 96.9 | 100.0 | 100.0 |

版本：geoplana 1.3.0。

## 开发

```bash
npm test            # 测试套件
npm run typecheck   # 类型检查
npm run lint        # biome 规范检查
npm run check:i18n  # 国际化守卫
npm run build       # 构建到 dist/
npm run check:all   # 本地一键门禁：与 CI 完全一致的全部检查（含三个 smoke 套件）
```

## 许可协议

[Apache-2.0](LICENSE) © 2026 yungkei
