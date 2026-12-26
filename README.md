# Geoplana

<p align="center">
  <strong>Universal external memory for AI agents</strong><br>
  <em>Two-layer storage · Lossless archive · Compaction rescue · Cross-agent persistent memory</em>
</p>

<p align="center">
  <a href="README-zh.md">中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@yungkei/geoplana"><img src="https://img.shields.io/npm/v/%40yungkei%2Fgeoplana?style=flat&label=npm" alt="npm version"></a>
  <img src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat" alt="license">
  <img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen?style=flat&logo=node.js" alt="node version">
  <img src="https://img.shields.io/badge/types-TypeScript-blue?style=flat&logo=typescript" alt="typescript">
</p>

---

Like the planarian worm (named for *Geoplana*, the land planarian genus): even when context gets "severed" — context compaction, session end, model switch — memory fully regenerates. Local, persistent memory for AI coding agents such as opencode and claude code.

## Why geoplana?

**Your agent forgets. Twice.**
When a long coding session hits the context limit, agents compact history into an LLM summary — and research ([Compact-Bench](https://arxiv.org/abs/2610.31710)) shows LLM summaries retain at most **~16%** of the structured details that recur in later requests. When the session ends, everything not written down is gone entirely. geoplana closes both gaps:

- **Before compaction**, the full transcript is snapshotted into a lossless archive — nothing is ever summarized away. Independent work on a plain-text log plus search reached **95–97%** recall vs **≤21%** for lossy baselines ([GrepMem](https://arxiv.org/abs/2611.25123))
- **Structured extraction** (deterministic rules, not LLM summaries) additionally curates the details worth keeping: in the same Compact-Bench study, plain mechanical extraction retained ~**79%** of recurring details — paths, commit IDs, error types, URLs, config values — versus ~16% for LLM summaries (**~5×**)
- **Cross-session, cross-agent**: the same memory follows you from opencode to claude code to any MCP-compatible agent — and it survives model switches too

**Built to be trusted with years of memories.**

- **Local-first & private**: single SQLite file, zero cloud dependency; `<private>` content never touches disk
- **Search in any language**: full-text search that actually works for Chinese, Japanese, Korean, Thai, Russian, Arabic…
- **Self-managing storage**: hot/warm/cold tiers (gzip shrinks data to ~25%), size quota, forgetting-curve eviction — memories you actually reuse never fade
- **You decide, not the AI**: conflicting memories are flagged and resolved by you (`memory_resolve`), never silently merged or deleted
- **Rules survive compaction**: one study found the first compaction summary already drops ~**1/3** of a task's constraints, and real user sessions lost "how the agent should work" rules ~**6×** more often than build specs ([Salle et al., 2026](https://arxiv.org/abs/2610.31778)) — geoplana keeps such rules as pinned memories across sessions
- **Upgrade-safe by design**: additive-only schema migrations, automatic pre-migration backups, and older versions refuse to write to newer databases rather than risk corruption

**Adopt in minutes.** One command wires it into claude code (pure config) or opencode (thin shim). Also usable as a typed npm library in your own agent.

## Features

- **Two-layer storage**: curated memories + lossless episode archive. SQLite + FTS5 with multilingual full-text search (CJK/Korean/Thai/Russian/Arabic/...), fully local, zero external dependencies
- **Local query expansion**: paraphrased, cross-language and morphological queries still hit — a curated English/Chinese concept table plus intent-scoped terms widen the query before matching (no model, no network). Two-character Chinese words match too, and literal matches always rank above expansion-only ones
- **Automatic capture**: decisions, preferences and errors the user states are extracted with deterministic rules; tool activity stays in the lossless episode archive; `<private>` content never touches disk
- **Compaction rescue**: full conversation snapshot archived before the agent compacts its context
- **Lifecycle management**: hot/warm/cold retention tiers (gzip compression + archive export), storage quota, forgetting-curve eviction, and GC cleanup of activity-log memories
- **Evidence-based recall quality**: every search is logged (query, full search input, scoring-parameter snapshot, hit scores, expansion provenance, hits tagged with branch and scope), outcomes are written back onto the query hits that surfaced them, and `memory_stats` reports the zero-hit rate, per-query used/useless rates and label coverage, LIKE/expansion contribution, scope hit-share, per-type value (decisions read and rated useful), extraction and conflict-resolution outcomes, GC activity and a noise audit (D0-D3)
- **Usage assurance**: `geoplana setup` writes a memory protocol into the agent's instructions file (AGENTS.md / CLAUDE.md) telling it when to search, when to save, and how to handle conflicts
- **Conflict resolution**: `memory_save` returns similar existing memories as `conflicts` instead of silently overwriting; the agent asks the user, then calls `memory_resolve` (keep-new / keep-old / keep-both)
- **MCP tools**: `memory_save` / `memory_search` / `memory_get` / `memory_update` / `memory_delete` / `memory_list` / `memory_capture` / `memory_context` / `memory_resolve` / `memory_feedback` / `memory_stats` / `memory_consolidate` / `memory_apply`

## Install

```bash
npm install -g @yungkei/geoplana
```

Data lives in `~/.geoplana/geoplana.db` (override with the `GEOPLANA_HOME` env var).

Working on geoplana itself:

```bash
git clone https://github.com/yungkei/geoplana.git
cd geoplana
npm install
npm run build
npm link        # makes the geoplana command globally available
```

## Quick start

### claude code (pure config, zero code)

```bash
geoplana setup claude-code
```

Writes hooks into `~/.claude/settings.json`: inject memories at session start → capture every turn → snapshot rescue before compaction.

### opencode (bridge shim)

```bash
geoplana setup opencode
```

Copies the shim plugin to `~/.config/opencode/plugins/` and registers the MCP server in `opencode.json` (other settings are preserved):

```json
{ "mcp": { "geoplana": { "type": "local", "command": ["geoplana", "mcp"] } } }
```

The shim is dual-generation — one file adapts at load time to both the opencode **V1** (≥1.16.2) and **V2** plugin APIs, so there is no version-specific artifact to choose. `setup` detects the installed opencode generation and reports compatibility.

`setup` also stamps the server entry with the fingerprint of the installed build. The MCP server is a long-lived process, so after an upgrade the running one would keep serving the old code; the stamp makes opencode restart it onto the new build. Re-run `geoplana setup opencode` after every upgrade (`/reload` in opencode works too). `geoplana doctor` prints the installed build, `memory_stats` reports the build the running server was started with — if the two differ, the server is stale.

### Any MCP agent

```json
{
  "mcpServers": {
    "geoplana": { "command": "geoplana", "args": ["mcp"] }
  }
}
```

Without a global install, run the published package directly:

```json
{
  "mcpServers": {
    "geoplana": { "command": "npx", "args": ["-y", "@yungkei/geoplana", "mcp"] }
  }
}
```

## CLI

```bash
# memories (curated layer)
geoplana save --namespace global --type decision --content "use Valkey for caching" --importance 0.9
geoplana search "caching decision" [--namespace a,b] [--limit 20]
geoplana list [--namespace a,b] [--type decision]      # alias: ls
geoplana get <id> / update <id> / delete <id> [--dry-run]   # aliases: view / rm
geoplana resolve --new-id x --old-id y --action keep-new

# scopes & archive
geoplana context --namespace global,project:/repo
geoplana capture --namespace session:abc --kind message --content "..." --session-id abc
geoplana episodes list [--session s1] [--kind note]    # browse the archive layer
geoplana episodes get <id>                             # compressed episodes decompress transparently

# backup & re-scoping
geoplana export --output backup.jsonl.gz [--layer all] # versioned backup
geoplana import backup.jsonl.gz [--dry-run]            # existing ids are skipped
geoplana rescope [--dry-run]   # re-scope existing memories into the shared scope (alias: migrate; NOT schema migrations)

# observability: stats = aggregate health, timeline = per-decision drill-down, flow = per-session causality
geoplana stats            # storage usage, memory mix, namespace spread
geoplana stats --perf     # plus per-event latency percentiles and outcome counters
geoplana stats --perf --event search,hook:recall:hits   # only these metric events
geoplana report [--type timeline] [--days 30] [--json] [--html [--view dev]]   # decisions: recalls and outcomes
geoplana report --type flow [--session id] [--json] [--html]   # session causality: recall nodes, decision impacts, corrections

# maintenance & integration
geoplana gc [--dry-run]   # retention GC: compress / export / evict
geoplana autotune         # self-tuning optimizer: dry-run report by default, --no-dry-run applies (alias: optimizer)
geoplana autotune --reset # restore all params to defaults (auditable, never a delete)
geoplana doctor           # schema version & integrity check
geoplana doctor --scan    # plus: report stored memories that stale/noisy rules would flag today
geoplana mcp              # run the MCP server over stdio
geoplana hook <event>     # universal hook handler (called by agent hooks)
```

## Memory scopes

Every memory lives in one of three scopes. The scope decides who can read it.

| scope | namespace | visible to | holds |
|---|---|---|---|
| global | `global` | every project and session | rules about how to work |
| project | `project:<path>` | every session of that repository | decisions and preferences |
| session | `session:<id>` | that one session | commands run, files changed, snapshots |

A session reads `global` + its project + itself.

Auto-extraction routes by durability, so a decision survives the conversation that produced it:

- **decisions and preferences** the user stated go to the project scope
- **instructions** go to the global scope
- **facts, errors and context** stay in the session scope - they are the activity log, not shared knowledge

Two rules keep the shared scopes clean:

- only **complete statements** are promoted. A fragment ("改为复制 |") stays in the session scope, because a shared scope is read by every later session
- only the **user's own words** are promoted. The agent narrating its work ("改为路径无关：...") documents a task, it does not decide.

Project paths are normalized (`D:\repo` and `D:/repo` are one namespace), and the project directory is recorded on every captured episode.

`geoplana rescope` (alias `migrate`) applies the same rules to memories captured before the rules existed: it promotes the statements that qualify, normalizes project namespaces, and reports everything it skipped and why. It never deletes.

```bash
geoplana rescope --dry-run   # preview
geoplana rescope             # apply
```

`geoplana stats` reports `durableScope`:

- `shared` - durable memories in a global or project scope, read by every later session
- `locked` - durable memories that qualify for sharing but still sit in a session scope. This is the backlog `geoplana rescope` would move
- `sessionOnly` - every durable memory in a session scope, including the ones that do not qualify and are meant to stay there

## Configuration

`~/.geoplana/config.json` (everything optional, sensible defaults):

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

| Option           | Description                                                                      |
| ---------------- | -------------------------------------------------------------------------------- |
| `recall.intent`   | Classify each recall prompt's intent (keyword heuristics, no LLM) and soft-boost matching memory types; `false` disables the boost |
| `recall.expansion` | Widen search queries with concept synonyms and intent-scoped terms (local, no model); `false` disables it |
| `recall.limit`    | Memories returned per recall injection                                                 |
| `recall.channelSeparation` | Reserve a small separate budget for hard-rule memories (`instruction`) so rules and contextual hits cannot crowd each other out (default `true`) |
| `recall.ruleBudget` | Max `instruction` items injected per recall (default `1`, range 0-5)                  |
| `recall.minCoverage` | Absolute evidence floor: minimum fraction of query content tokens that must appear in a direct hit (default `0.2`, range 0-1); relative rank alone never admits a weak hit |
| `recall.minBridge` | Minimum distinct corroborating concept bridges required for expansion-only (cross-language) hits to inject (default `2`, range 1-6) |
| `recall.implicitCredit` | Track ignored injections and cool down episodic memories (`decision`/`fact`/...) that keep getting recalled without being used; standing rules (`instruction`/`preference`) and pinned memories are never cooled (default `true`) |
| `recall.ignoreWindowTurns` | User turns an injection has to be used before the window counts as ignored (default `1`, range 1-10) |
| `recall.cooldownInjections` | Consecutive ignored windows before a cooldown starts (default `3`, range 1-20)        |
| `recall.cooldownTurns` | How many recall cycles a cooled-down memory stays suppressed before becoming eligible again (default `5`, range 1-50); explicit useful feedback recovers immediately |
| `recall.queryContextualization` | Resolve deictic prompts ("那个方案...") with recent session entities for retrieval; explicit new-topic queries pass through unchanged (default `true`) |
| `recall.contextWindowTurns` | How many recent user messages supply context entities (default `4`, range 1-10) |
| `recall.maxContextTerms` | Max context entity terms added to a deictic query (default `6`, range 1-16) |
| `recall.sessionStartRecentLimit` | Max non-pinned recent items in the automatic `session-start` bundle (pinned items still included; default `5`, range 0-20; explicit `memory_context` calls are unchanged) |
| `recall.contextFitBoost` | Bounded context-fit tilt among candidates that already passed evidence gates (also decides ties in `slotKey` competition; default `0.15`, range 0-0.3) |
| `recall.notice`   | Print a one-line stderr notice whenever a recall surfaces memories (default `false`) |
| `optimizer.enabled` | Run the self-tuning optimizer on MCP server start (off by default; `geoplana autotune` runs it manually) |
| `optimizer.windowDays` | Evidence window in days the optimizer replays                             |
| `hotDays`        | Days episodes stay fully searchable (hot tier)                                   |
| `coldDays`       | Days compressed episodes are kept; `-1` = keep forever, `0` = export immediately |
| `maxStorageMb`   | DB size quota; GC escalates when exceeded                                        |
| `evictThreshold` | Forgetting-curve eviction threshold (pinned memories are never evicted)          |
| `autoGc`         | Run GC automatically when the MCP server starts                                  |
| `metrics.queryLog` | Log every search as evidence (query, namespaces, branch-tagged hits) for the recall quality report; `false` disables it |
| `capture.extractionMode` | `off` (default) runs deterministic keyword extractors on capture; `host` archives episodes losslessly and leaves semantic writing to host-model consolidation via `memory_consolidate` / `memory_apply` (UMP two-tool flow: model proposes `ADD`/`UPDATE`/`SUPERSEDE`/`NOOP`, deterministic verifier checks grounding, verbatim anchor substring, actor, state and idempotency by `batchId`) |
| `capture.aiDerived` | Opt-in (`false` default): run the keyword-trigger extractor over assistant messages into session scope. Off by default because keyword triggers also match examples and narration |
| `capture.qaDerived` | Opt-in (`false` default): pair user questions with following assistant answers into session facts (user role only, one pair per question; harness notifications never pair) |

Environment variables: `GEOPLANA_HOME` (data directory), `GEOPLANA_CMD` (command path used by agent shims), `GEOPLANA_RECALL=0` (disable opencode per-turn recall; on by default), `GEOPLANA_DEBUG=1` (debug logs). Hybrid retrieval (opt-in): `GEOPLANA_EMBED=1` enables vector recall fused with the lexical pool, `GEOPLANA_EMBED_MODEL` (default `bge-m3`) and `GEOPLANA_EMBED_URL` (default `http://127.0.0.1:11434`) select the local Ollama embedding model and endpoint; with the endpoint down, search degrades to lexical-only.

## Use as a library

geoplana is also an npm package (`@yungkei/geoplana`) — third-party programs can embed it directly:

```bash
npm install @yungkei/geoplana
```

```ts
import { Geoplana, createStorage, createMemoryStorage } from "@yungkei/geoplana"

const geoplana = new Geoplana(createStorage("/path/to/geoplana.db"))

geoplana.memories.save({ namespace: "global", type: "decision", content: "Use Valkey for caching" })
const hits = geoplana.search.search({ query: "caching", includeEpisodes: false })
const bundle = geoplana.context.build({ namespaces: ["global"] })

geoplana.close()
```

All core services are typed and exported: `memories` / `search` / `capture` / `context` / `retention`. To plug in a custom storage engine, implement the `Storage` interface and pass it to the `Geoplana` constructor.

## Quality evaluation

### Recall quality (bilingual benchmark)

A self-built bilingual benchmark, run locally on one machine: 50 synthetic memories, 40 cases x 4 query variants = 160 queries. By default geoplana runs its own deterministic retrieval - no embedding model, no LLM extraction step - so the first row reflects the retrieval quality you get out of the box. The hybrid row opts into vector recall fused with the lexical pool (reciprocal rank fusion): `GEOPLANA_EMBED=1` with a local Ollama embedding model (bge-m3 in this run), same corpus, same formulas, one run = one table.

recall@k is the share of queries whose expected memory appears within the top k results (any one expected memory in the top k counts as a hit). The four variant columns are recall@1; the overall columns report k = 1, 3, 5 and 10. The four variants probe different query styles: *same-language* asks in the language the memory was written in, *cross-language* asks in the other language, *colloquial zh* uses spoken-style Chinese, and *paraphrase* rewords the original question. The corpus is synthetic test data, not real user content; every number is a real measurement from running geoplana against it.

| system | same-language | cross-language | colloquial zh | paraphrase | overall recall@1 | overall recall@3 | overall recall@5 | overall recall@10 |
|---|---|---|---|---|---|---|---|---|
| geoplana | 100.0 | 77.5 | 82.5 | 92.5 | 88.1 | 96.9 | 98.8 | 100.0 |
| geoplana (hybrid) | 100.0 | 77.5 | 82.5 | 95.0 | 88.8 | 96.9 | 100.0 | 100.0 |

Version: geoplana 1.3.0.

## Development

```bash
npm test            # test suite
npm run typecheck   # type checking
npm run lint        # biome lint + format check
npm run check:i18n  # CLI/i18n guard
npm run build       # build to dist/
npm run check:all   # full local gate: every check CI runs, including the smoke suites
```

## License

[Apache-2.0](LICENSE) © 2026 yungkei
