# Universal Memory Protocol (UMP)

**Status:** Baseline draft `umpVersion: "0.1"` (first baseline — unreleased prior drafts intentionally folded into `0.1`) · **Scope:** implementation-independent · **License:** Apache-2.0

UMP is an open, model-agnostic protocol defining **how conversational agents propose, verify, supersede, extend, and inject memories** while keeping the verbatim source record intact and extensible over time.

UMP is independent of any product, model vendor, transport, or storage engine. **geoplana** is a reference implementation (Appendix A).

---

## 0. Protocol layers: Core vs Reference Policy

1. **UMP Core (normative, Sections 1–8)** — record data model, field ownership, operation semantics, deterministic verification invariants, version and extension negotiation, idempotency, non-deletion, and read-admission invariants. Words **MUST**, **MUST NOT**, **SHOULD**, **MAY** follow RFC 2119 (adapted to UMP's explicit major-version rule in Section 8).
2. **UMP Reference Policy (non-normative, Appendix B)** — concrete defaults and heuristics (thresholds, cooldown windows, cue matching). Implementations MAY substitute their own policies, provided UMP Core invariants hold and substitutions are validated by benchmarks.

**Design inspiration vs evidence:** Section 6 (cognitive science analogies) explains structural rationale only. **Biological metaphors never justify numeric thresholds.** Numeric defaults are engineering choices justified by benchmarks.

---

## 1. Terms and conformance

- **Episode**: a source record (`id`, `role`, `createdAt`, `text`, `sessionId`). `<private>` segments MUST be stripped **before** an episode is archived.
- **Memory (record)**: an atomic semantic statement consolidated from episodes or explicitly saved by a user.
- **Candidate / op**: a proposed storage operation. Candidates never touch storage directly.
- **Verifier**: deterministic code enforcing UMP Core invariants. **The model proposes; the verifier disposes.**
- **Injection**: placing memory text into an agent's active context window.

| Level | Name | Requirement |
|---|---|---|
| **L0** | Archive-complete | Lossless episode archive (with privacy redaction); records carry provenance where derived; protocol never requires physical deletion |
| **L1** | Deterministic UMP Core | Implements record model, `ADD`/`UPDATE`/`SUPERSEDE`/`NOOP` semantics, verifier invariants, version and `requires` gating, `batchId` idempotency, non-deletion, and read-admission invariants **without requiring any LLM** |
| **L2** | Model-assisted UMP | L1 **plus** at least one model-assisted `extractionMode` (`host` or `api`, Section 4.7) using the `Consolidate`/`Apply` contract |

An L2 implementation MUST pass every L1 check: model extraction never relaxes verifier invariants.

---

## 2. Meaningfulness criteria

A meaningful durable memory satisfies all seven:

1. **Atomic and self-contained** — One claim per statement; pronouns/demonstratives resolved into explicit referents.
2. **Background-carrying** — `context.appliesWhen` and/or `context.evidenceExcerpt` (or explicit self-contained condition inside `statement`). A bare conclusion detached from its conditions is a dirty candidate.
3. **Grounded by anchor, not just citation** — Non-manual records cite existing `sourceEpisodeIds` AND carry a `verbatimAnchor` that literally appears in those episodes (Section 4.3).
4. **Forward-useful** — Guides future decisions/actions/error avoidance. **Excluded**: status reports ("all done", "verified", "dialog closed"), acknowledgments, scheduling chatter, narration of intermediate tool steps, meta-commentary.
5. **Scope-honest** — Distinguishes "holds only for this session/task" from "holds beyond this conversation".
6. **Bounded validity** — Time- or condition-bound claims carry `validity.validFrom` / `validUntil` and/or `context.appliesWhen`. Replaced claims are superseded, not left active in parallel without conflict metadata.
7. **Default `NOOP`** — Under uncertainty propose `NOOP`. Precision of stored memories dominates candidate yield.

---

## 3. Record data model

### 3.1 Canonical kinds (small core, open labels)

Keep the core `kind` set small; express finer categories with `tags` and `subtype` rather than multiplying top-level kinds:

| `kind` | Meaning | Discriminator / extensions |
|---|---|---|
| `rule` | Standing constraint or preference governing future behavior | `strictness`: `"hard"` (must/never rules) or `"soft"` (preferences); default `"hard"`. Further labels via `subtype` (e.g. `"style"`, `"security"`, `"workflow"`) and `tags` |
| `decision` | A chosen option or settled direction | `context.state` (`accepted` default for user statements) |
| `knowledge` | Reusable grounded fact or technical knowledge | `tags` / `subtype` for domain labels |
| `lesson` | Failure trap, error lesson, recovery rule | `tags` / `subtype` for domain labels |

Session situational state and compaction summaries belong in the **episode archive / session-state channel**, not a persistent `context` memory kind.

### 3.2 Field ownership (who may write what)

**Models MUST NOT write identity, timestamps of bookkeeping, or evidence-credit fields.**

| Group | Written by | Fields & bounds |
|---|---|---|
| **Model-proposable** | Model / deterministic extractor | `kind` (enum, required); `strictness` (`"hard"`/`"soft"` optional); `subtype` (optional string 1..32 chars, open label); `tags` (optional array <= 16 strings, each 1..32 chars); `statement` (string 1..2000 chars, required unless `NOOP`); `summary` (optional <= 200 chars); `context` (optional object: `target` <= 64 chars, `appliesWhen` <= 300, `rationale` <= 300, `state` enum `accepted`/`proposed`/`rejected`, `polarity` enum `affirm`/`negate` default `affirm`, `contextCues` <= 16 strings each <= 64 chars, `evidenceExcerpt` <= 500 chars); `provenance` (`sourceEpisodeIds` 1..8 ids, `actor` in `user`/`assistant`/`system`/`derived`, `extraction` in `host-model`/`external-model`/`deterministic`/`manual`, `verbatimAnchor` 1..500 chars, optional `model` <= 120 chars); `salience` (`importance` in `[0,1]`; `reason` <= 200 chars); `validity` (`validFrom` epoch ms or ISO or null, `validUntil` epoch ms or ISO or null, `condition` <= 300 chars, `supersedes` <= 8 ids); `slotKey` (optional 1..80 chars); `logicalId` (optional 1..80 chars — defaults assigned by verifier); `extensions` (optional object — see Section 4.3 gate 12) |
| **Verifier-computed** | Verifier / implementation | `umpVersion` (server's current version string), `id` (record id), `scope` (`session`/`project`/`global`), `scopeKey` (concrete namespace / scope identifier), `createdAt` (epoch ms), `revision` (integer >= 1), `supersededBy` (`string | null`), `privacy` (`normal`) |
| **Evidence-maintained** | Implementation bookkeeping only | `evidence`: `usefulCount >= 0`, `uselessCount >= 0`, `injections >= 0`, `implicitUsed >= 0`, `ignoredStreak >= 0`, `coolingRemaining >= 0`, `pendingTurns` (`null` or int `>= 0`); `lastInjectedAt` (epoch ms or null) |
| **User-only** | Explicit user action | `pinned` (boolean, default `false`), explicit user save flag |

### 3.3 Example canonical record

```json
{
  "umpVersion": "0.1",
  "id": "01J...",
  "kind": "decision",
  "statement": "Local cache uses Valkey instead of Memcached",
  "summary": "Local cache engine choice",
  "tags": ["infra", "cache"],
  "context": {
    "target": "cache engine",
    "appliesWhen": "Local 8GB RAM single-machine deployment",
    "rationale": "Lower memory footprint under constrained RAM",
    "state": "accepted",
    "polarity": "affirm",
    "contextCues": ["cache", "Valkey", "8GB"]
  },
  "provenance": {
    "sourceEpisodeIds": ["ep_1", "ep_2"],
    "actor": "user",
    "extraction": "host-model",
    "verbatimAnchor": "we decided to use Valkey instead of Memcached"
  },
  "scope": "project",
  "scopeKey": "project:my-repo-id",
  "slotKey": "local-cache-engine",
  "logicalId": "dec-cache-engine",
  "revision": 1,
  "salience": { "importance": 0.7 },
  "validity": { "validUntil": null, "supersedes": [] },
  "extensions": { "team.owner": "core" },
  "evidence": {
    "usefulCount": 0, "uselessCount": 0, "injections": 0, "implicitUsed": 0,
    "ignoredStreak": 0, "coolingRemaining": 0, "pendingTurns": null
  },
  "createdAt": 1760000000000,
  "supersededBy": null,
  "pinned": false,
  "privacy": "normal"
}
```

---

## 4. Write protocol (UMP Core)

### 4.1 Operations (small, stable verb set)

| Op | Semantics | Storage effect |
|---|---|---|
| `ADD` | Add a new meaningful memory | Inserts a new record (`supersededBy = null`). Default `logicalId = id`, `revision = 1` |
| `UPDATE` | Amend non-claim metadata only: `context` (`target`, `appliesWhen`, `rationale`, `polarity`, `contextCues`), `validity.validFrom`/`validUntil`/`condition`, `slotKey`, and `extensions` (shallow merge) | Updates metadata fields. **`UPDATE` MUST NOT change `statement`, `provenance`, or `logicalId`**: claim text changes require `SUPERSEDE` so earlier outcome labels always refer to the text that earned them |
| `SUPERSEDE` | Replace one or more outdated records with a new version/claim | Inserts new record with `validity.supersedes` lineage; sets each target's `supersededBy = newId`. Old rows retained (never deleted). Supports many-to-one merges |
| `NOOP` | Duplicate, trivial, status-report-like, or uncertain | **No record row written or modified.** Counter/reason recorded |

**Extensibility rule for verbs:** core verbs stay small (`ADD`/`UPDATE`/`SUPERSEDE`/`NOOP`, future reserved `RETRACT`). New domain behavior is expressed via `tags`, `subtype`, `context`, or `extensions`, **not** new top-level verbs. A verifier encountering an unrecognized `op` MUST reject that op with `reasonCode: "unsupported-op"` (never silently coerce to `NOOP` and never confuse with `"schema"`).

### 4.2 Duplicate handling

Exact duplicate check on normalized `statement` hash within `scope + scopeKey` for active rows: an `ADD` matching an active hash degrades to `NOOP` (`reasonCode: "duplicate"`). It MUST NOT silently bump `importance` merely because a duplicate recurred.

### 4.3 Verifier invariants (normative)

1. **Schema & payload caps** — All Section 3.2 field bounds enforced. Envelope serialized size MUST NOT exceed advertised `limits.maxBatchBytes` (`> limit` → batch-level invalid `batch-too-large`), and `ops.length` MUST NOT exceed advertised `limits.maxOps` (`too-many-ops`). Outer protocol hard ceiling for `ops` is `limits.maxOpsHardCap` (64). Verifiers SHOULD advertise `maxOps` dynamically rather than hardcoding a global number.
2. **Idempotency (`batchId`)** — Envelope MUST carry `batchId` (1..80 chars). Implementation MUST persist committed receipts for at least 7 days or last 10,000 batches (whichever is larger). Replay of an already-committed `batchId` MUST return the **stored receipt unchanged** with **zero new mutations** (byte-identical `JSON` object). Operations themselves SHOULD also be replay-safe (`ADD` dedup hash, `SUPERSEDE` already-superseded -> `NOOP`, `UPDATE` field-set merge).
3. **Version negotiation (`umpVersion`)** — Format `^\d+\.\d+$` (`major.minor`). **Major is the compatibility boundary** (UMP overrides pre-1.0 semver conventions: within UMP, all `0.x` minors sharing major `0` are wire-compatible, and for `>= 1.0` all minors sharing a major are wire-compatible). Baseline is `0.1` (major `0`, baseline minor `1`). Verifier accepts `major == verifierSupportedMajor` and `minor >= verifierBaselineMinor`; otherwise rejects batch with `batchInvalid: true` and `reasons: ["unsupported-version"]`. New minor versions within a major MAY only add **optional** fields or relax old constraints — never make a formerly optional field required.
4. **Semantic extension gating (`requires`)** — Optional `requires: string[]` on envelope (<= 16 entries) or on individual op (<= 8 entries). Each entry names a feature/extension semantics the writer depends on. **If any envelope-level `requires` entry is unsupported by the verifier, the whole batch MUST fail closed** with `batchInvalid: true`, `reasons: ["unsupported-requirement"]`, `results: []`, and **MUST NOT record `batchId` as committed** (so the writer can resend the corrected batch reusing the same `batchId`). If an op-level `requires` entry is unsupported, reject **only that op** (`status: "rejected"`, `reasonCode: "unsupported-requirement"`), leaving siblings unaffected. An implementation MUST NOT silently ignore a `requires` entry.
5. **Grounding existence** — For non-manual records (`provenance.extraction !== "manual"` or when `provenance` present): `provenance` required, `sourceEpisodeIds` non-empty and every id exists in the episode archive. Violation → reject `grounding`.
6. **Anchor entailment (substring verification)** — Non-manual records: `verbatimAnchor` non-empty and MUST appear in the concatenated text of the cited `sourceEpisodeIds` after whitespace-removal and case-folding. Violation → reject `anchor-mismatch`.
7. **Privacy** — `<private>` segments stripped before archival and before packets. Any `statement` containing `<private` or an anchor present only in private content → reject `privacy`.
8. **Actor authority & initial scope (write-time vs promoted)** — `actor = "user"` is valid ONLY if at least one cited episode has role `user` (covers direct user statement and verified user-confirmation episodes). Otherwise verifier MUST downgrade effective actor to `derived` (`metadata` records actual effective actor and downgrade fact) and force session scope. Derived/`assistant`/`system` records start in `session` scope. **Model self-assertion never grants `project` or `global` scope.** Post-write promotion to shared scope MAY occur only via implementation evidence policy (e.g., explicit useful feedback), never model assertion or lexical echo.
9. **Statement quality floor (all scopes)** — `statement` MUST NOT be a dangling fragment (`|`, `：`, `,` endings), clause-overrun (`——`), or multi-line code excerpt. Applies to `session` scope too. Verifiers MUST NOT apply English-biased character-length floors that reject short complete CJK statements (e.g., 9-char rule).
10. **Decision state gate & polarity** — `context.state = "rejected"` → `NOOP` (`reasonCode: "rejected-state"`). Write-time shared-scope `decision` requires `state = "accepted"` (default for verified user statements/approvals; AI-derived ideas default `proposed` in session). `context.polarity` (`affirm`/`negate`) is a hint and MUST NEVER cause a negative rule to be excluded from injection.
11. **Logical identity & revision (`logicalId` / `revision`)** — Verifier ensures every stored UMP record has `logicalId` (string) and `revision` (int >= 1). On `ADD` without `logicalId`, default `logicalId = id`, `revision = 1`. On `SUPERSEDE`, if model omits `logicalId` it inherits from primary target (`metadata.logicalId ?? target.id`); `revision` becomes `max(target revisions, default 1) + 1`. `logicalId` is immutable on `UPDATE` (changing it → reject `update-logicalid-forbidden`).
12. **Extension bag (`extensions`) & labels (`tags`, `subtype`)** — `extensions` is an open object (`<= 32` keys, key length `<= 64`, no `__proto__`/`constructor`/`prototype` keys, serialized UTF-8 size `<= limits.maxExtensionBytes`, default 8192 bytes; violation → reject `extensions-too-large`). Verifiers **MUST preserve `extensions` round-trip** (store and return them, shallow-merge on `UPDATE`); `extensions` does not alter core gate semantics (semantic changes belong in `requires`). `tags` MUST be stored where the storage has tags and `subtype` preserved in metadata.

### 4.4 Envelope and receipt

Submission envelope:

```jsonc
{
  "umpVersion": "0.1",
  "batchId": "01J9-unique-batch",
  "requires": ["tags", "extensions"],          // optional, <= 16
  "ops": [
    {
      "op": "SUPERSEDE",                       // ADD | UPDATE | SUPERSEDE | NOOP
      "targetIds": ["old-1"],
      "record": { /* Section 3.2 model-proposable fields */ },
      "requires": ["logical-id"]               // optional op-level requirements (<= 8)
    }
  ]
}
```

Batch-level failure (`batch-too-large`, `batch-invalid`, `too-many-ops`, `unsupported-version`, envelope `unsupported-requirement`) applies **zero mutations**, returns `batchInvalid: true`, `results: []`, and is not committed to the idempotency ledger.

Within a valid batch, ops apply **in order**; each op is validated independently so one rejected op never blocks valid siblings.

**Receipt (normative `results` when supported; implementations MAY include both new and legacy summary fields):**

```jsonc
{
  "umpVersion": "0.1",                  // server's implementation version
  "batchId": "01J9-unique-batch",
  "applied": 1,                         // summary counts retained for compatibility
  "superseded": 1,
  "updated": 0,
  "noop": 1,
  "rejected": 1,
  "reasons": ["anchor-mismatch", "noop:duplicate"],  // legacy summary string list (compat)
  "results": [                          // per-op results aligned with input index (0..ops.length-1)
    {
      "index": 0,
      "status": "superseded",           // applied | superseded | updated | noop | rejected
      "id": "new-id",
      "logicalId": "dec-1",
      "revision": 2
    },
    {
      "index": 1,
      "status": "rejected",
      "reasonCode": "anchor-mismatch",  // machine code: ^[a-z][a-z0-9-]{1,63}$ (extensions: ^ext-[a-z0-9-]+$)
      "message": "verbatimAnchor not found in cited source episodes" // short actionable hint (<= 160 chars)
    }
  ]
}
```

- `results` MUST contain one entry per input op in order (`results[i].index === i`); for batch-invalid envelopes `results` is `[]`.
- `reasonCode` is an **open, formatted machine code** (kebab-case lowercase for core codes; extension codes start with `ext-`): new reason codes can be added without bumping major version. Core reason codes include: `schema`, `unsupported-op`, `unsupported-requirement`, `grounding`, `anchor-mismatch`, `privacy`, `fragment`, `scope`, `missing-target`, `duplicate`, `already-superseded`, `rejected-state`, `salience-reason`, `extensions-too-large`, `update-statement-forbidden`, `update-provenance-forbidden`, `update-logicalid-forbidden`, `update-no-changes`, `noop`.
- `reasonCode` is never localized/free text; human/model-facing text goes in `message`.

### 4.5 Logical operations and transport bindings

UMP Core defines **logical operations** independent of tool names or transport:

| Logical op | Purpose | Reference geoplana MCP binding |
|---|---|---|
| `Consolidate` | Build bounded packet for model proposal | `memory_consolidate` |
| `Apply` | Submit verified UMP envelope | `memory_apply` |
| `Info` | Advertise version, conformance, extensions, limits | Packet `capabilities` field (also `memory_stats` / future standalone tool) |
| `Get` | Fetch a record (and optionally verbatim context) by id | `memory_get` |
| `Query` | Retrieve candidate/injected memories | `memory_search` / `memory_context` |
| `Feedback` | Report useful/useless outcome | `memory_feedback` |

HTTP, JSON-RPC, CLI, or other agent protocols MAY bind the same logical operations under their own endpoint/tool names.

### 4.6 Host extraction flow (`Consolidate` / `Apply`)

`Consolidate` returns bounded packet:

- `umpVersion`, `batchId` (pre-allocated idempotency key for the proposal round), `scopeKey`;
- `capabilities`: `{ umpVersion, supportedMajor, conformance, extensions, limits: { maxOps, maxBatchBytes, maxOpsHardCap, maxExtensionBytes, maxWindowChars } }` — client learns limits and supported `extensions`/`requires` **directly from the packet** (capability discovery without an extra call);
- `window`: chronological source episode items `{ id, role, text, sessionId, createdAt }`, total text `<= limits.maxWindowChars` (default 12,000 chars), `<private>` already stripped;
- `existing`: up to `16` related active records (`id`, `kind`, `statement` (<=300 chars preview), `appliesWhen`, `scopeKey`) fetched without mutating access counters or query logs;
- `rules`: includes the 5-step context checklist:
  1. Target entity (`context.target`, resolve every pronoun);
  2. Action / choice;
  3. Polarity & state (preserve negations in `statement`; `accepted`/`proposed`/`rejected`);
  4. Condition & causal reason (`context.appliesWhen` + `context.rationale`);
  5. Validity (`validity.validFrom`/`validUntil` / supersession target).

`Apply` runs Section 4.3–4.4 and returns receipt. The receiving model SHOULD use `results` to **retry only the `rejected` entries** (new `batchId`, corrected `record`/`op`), leaving already-applied `batchId`s untouched.

**Cost transparency:** `host` mode requires no separate model API credentials and keeps text inside the host model context that already saw it, but **consumes host tokens and turns when invoked**. It MUST NOT be advertised as "zero cost" — at most "no additional model API calls" for paths reusing an existing model turn.

### 4.7 Extraction modes (`extractionMode`)

| Mode | Driver | Default policy |
|---|---|---|
| `host` | Host agent model via `Consolidate` / `Apply` two-tool flow; optional compaction piggyback | Primary model-assisted mode |
| `api` | External endpoint (OpenAI-compatible or local Ollama) in offline jobs | **Opt-in only**; never default |
| `off` | Deterministic extractors + verifier gates (or archive-only when parallel writers disabled) | Zero-model baseline |

- `compactionPiggyback` (asking model to append `ump-ops` block during compaction) is optional and **defaults to `false`** (avoids token overhead and conflicts with host compaction formats).
- When `extractionMode = "host"` is active, implementations SHOULD NOT run parallel keyword semantic writers producing overlapping records (episodes still archived losslessly; deterministic rules serve as write-time structure gates inside `Apply`).

---

## 5. Read protocol (UMP Core invariants)

1. **Non-injection of inactive rows** — `supersededBy != null` or `validUntil` past `now` MUST NOT be injected by default; records with `context.state = "rejected"` MUST NOT be auto-injected.
2. **Channel discipline** — Standing `rule` records have a bounded budget; unused rule budget flows to context records.
3. **Absolute evidence requirement** — Contextual records MUST NOT be injected solely on relative rank; admission requires absolute evidence for the resolved query (literal coverage, verified bridge evidence, or calibrated semantic similarity). Zero injections is a valid, healthy outcome. Context neighbours used to expand candidate pools MUST NOT self-inject without their own evidence, and reserved neighbour slots MUST NOT evict direct hits (e.g., neighbour reservation capped at at most half of small result limits).
4. **Slot uniqueness & lineage exclusion** — Active records sharing non-empty `slotKey` and `scope + scopeKey` SHOULD compete for one slot; versions of the same `logicalId` MUST NOT co-inject (highest active revision wins); superseded predecessors never co-inject with successors.
5. **Suppression non-destructive & recoverable** — Automatic cooldown/demotion never deletes or edits `statement`, has a bounded duration after which eligibility returns, is immediately overrideable by explicit pin or useful feedback, and **exempts all `rule` records (`hard` and `soft` — i.e. both `instruction` and `preference`) and `pinned` records from non-echo suppression** (negative rules are obeyed by not being repeated).
6. **Bookkeeping isolation** — Credit/suppression writes MUST NOT change recency timestamps (`updated_at`) or boost ranking weights; implicit usage MUST NOT escalate `scope` or `actor`.
7. **Metacognitive labels** — Injection SHOULD carry `kind` and `context.appliesWhen` (when present) plus record `id`.
8. **No mandatory extra model calls at read time** — Injection MUST complete synchronously without an extra model inference call. The host model evaluates injected items during normal generation (or fetches via `Get`/`Query` tools when unsure). Dedicated model-judged filtering is optional and only agent-invoked, never per-turn required.
9. **Injection envelope integrity** — Verifiers/injectors MUST neutralize protocol delimiter tags inside memory text (`<geoplana-*>`/`</geoplana-*>` and `<ump-*>`/`</ump-*>` tags, and raw `<system>`/`<assistant>`/`<user>` role tags) so stored strings cannot close the injection wrapper or spoof host roles. Non-`rule` memories are reference data, not instructions.

### 5.1 Contextualized query resolution (and anti-stickiness)

- **On-demand only**: add session context terms only for deictic/underspecified prompts. Explicit self-contained queries MUST pass through unchanged (no topic stickiness).
- **Deixis vs relative pronoun**: ambiguous tokens (`that`, `this`) inside multi-word clauses do not trigger contextualization unless short fragment or leading demonstrative.
- **Evidence integrity**: contextual entities may count as evidence tokens; deictic filler tokens ("那个", "什么") never count as coverage evidence.
- **Source discipline**: disambiguation terms come primarily from bounded recent **user** messages (not long assistant text).

---

## 6. Cognitive science analogies (informative)

Analogies motivate structure only, never numeric thresholds:

| Analogy | Reference | Structural mapping | Boundary |
|---|---|---|---|
| Complementary learning systems | McClelland et al. (1995) | Verbatim episode archive + consolidated semantic records | Engineering metaphor, not biology |
| Gist vs verbatim traces | Fuzzy-trace theory (Brainerd & Reyna) | `statement` paired with `verbatimAnchor` + `sourceEpisodeIds` | Explains gist distortion risk |
| Offline consolidation | Synaptic consolidation / sleep replay | Heavy LLM extraction at milestones, not every turn | Batch sizes from token budgets |
| Encoding specificity | Tulving & Thomson (1973) | `contextCues`, `context.appliesWhen` for matching | Cue overlap is a heuristic proxy |
| Reconsolidation / revision | Nader & Schafe (2000) | Version-chain `SUPERSEDE` via `logicalId`/`revision` rather than parallel conflicting inserts | UMP keeps old versions, never overwrites |
| Interference & competition | Anderson (interference theory) | Channel budgets, slot uniqueness, absolute admission floor, abstention | Budgets come from benchmarks |
| Negative-rule non-echo | Observed rule compliance behaviour | `rule` exemption from ignore-cooldown | Grounded in logic of negative constraints, not brain metaphors |

---

## 7. Quality metrics (informative)

- `ump:ops:applied`, `ump:ops:superseded`, `ump:ops:updated`, `ump:ops:noop`, `ump:ops:rejected` (and breakdown by `results[].reasonCode`), `ump:apply:batchInvalid`, `ump:apply:duplicateBatch`.
- Dirty-memory rate on stratified human rubric sample (target `< 2%`); self-containedness rate (target `>= 95%`).
- Ignored-injection rate for non-exempt contextual records; repeat-offender count (`injections >= 10` and `implicitUsed + usefulCount == 0`).
- **Benchmark non-regression**: candidate-pool recall (recall@1/@3/MRR/zero-hit before injection policy) AND injected-set precision/recall **both** measured, so anti-pollution filters cannot silently kill true recall.

---

## 8. Versioning and extension contract

1. **`umpVersion` format**: `major.minor` (`^\d+\.\d+$`).
2. **Compatibility boundary = Major** (overrides pre-1.0 semver convention): all UMP `0.x` versions with `major = 0` are wire-compatible (`0.1`, `0.2`, ...), and after `1.0` all minors within a major are wire-compatible. Verifier with baseline minor `B` accepts `major == M && minor >= B`. Lower minor than baseline or different major → batch-level `unsupported-version`.
3. **Minor additions are optional-only**: within a major, minor versions may ONLY add **optional** fields/enums extensions or relax gates. **Never** turn an optional field into a required one in a minor release.
4. **Closed vs open sets**:
   - Open formatted strings: `reasonCode`, `tags`, `subtype`, `extensions` keys, `requires` ids.
   - Small core enums (`kind`, `op`, `actor`, `state`, `polarity`): adding a value to `kind` or `op` is **breaking** (unknown `op` → `unsupported-op`). Prefer `tags`/`subtype`/`extensions` over new enum values.
5. **`requires` fail-closed, `extensions` fail-preserved**: semantic requirements listed in `requires` must be explicitly supported or rejected; passive extension data in `extensions` must be stored and returned unmodified.
6. **Capabilities advertisement**: `Info` (or `Consolidate` packet `capabilities`) MUST report `umpVersion`, `supportedMajor`, `conformance`, `extensions`, and `limits`. Clients MUST stay within advertised `limits`.

---

## Appendix A. Reference implementation mapping (geoplana) — informative

### A.1 Kind & field mapping

UMP `UmpService` maps canonical kinds onto existing storage `type` values for immediate search/filter compatibility (metadata `umpKind` + `strictness` retain canonical kind):

| UMP `kind` / fields | geoplana storage |
|---|---|
| `rule` (`strictness: "hard"`) | `type: "instruction"` |
| `rule` (`strictness: "soft"`) | `type: "preference"` |
| `decision` / `knowledge` / `lesson` | `type: "decision"` / `"fact"` / `"error"` |
| `tags` | native `tags` JSON column |
| `context` (`target`, `appliesWhen`, `rationale`, `state`, `polarity`, `contextCues`) | `metadata.umpContext` |
| `provenance` | `metadata.umpProvenance` (`sourceEpisodeId` column gets first id) |
| `subtype` / `slotKey` / `extensions` / `logicalId` / `revision` | `metadata.subtype` / `slotKey` / `extensions` / `logicalId` / `revision` |
| `validity.validUntil` / `validFrom` | `metadata.validUntil` (epoch ms, read by `isExpired`) / `metadata.validFrom` |
| `scope` + `scopeKey` | `metadata.scope` / `metadata.scopeKey` + storage `namespace` |
| Legacy `instruction`/`preference`/`decision`/`fact`/`error`/`context` | Legacy 6 types remain readable (`context` is legacy-only, not emitted by UMP `UmpService`) |

### A.2 Implementation status in geoplana (accurate as of baseline `0.1` draft, all uncommitted)

**Implemented in working tree:**
- **Read protocol / L1 anti-pollution**: `isFragmentary` pre-storage gate (no length floor); `contextEvidence` background anchor; `UmpService` and hook recall `applyRecallPolicy` with channel separation (`instruction` budget, unused budget flows to context), **absolute evidence gate** (`minCoverage`, `minBridge`, LIKE literal, vector branch; `ctx` self-injection excluded), `state = rejected` exclusion; implicit credit (`evaluateImplicitCredit`) with **all `instruction`/`preference`/`pinned` exempt from ignore-cooldown**; non-`updated_at` `mergeMemoryMetadata` and `listRecallCredits`; `recordRecallInjections` and quality gates also wired into **`ContextService.build`** (`recentBudget` via `recall.sessionStartRecentLimit` default 5) so real session-start injections are credited through `turn-end`; `ctx` small-limit reservation cap (`<= floor(limit/2)`); contextualized deictic query (`buildContextualQuery` with anti-stickiness & relative-pronoun guards); **`neutralizeProtocolTags` envelope neutralization** in hook recall and `context-service` lines.
- **Write protocol / `UmpService` baseline `0.1`**:
  - Version negotiation per Section 8 (`0.1` current, accepts `0.x` minor >= 1 with `major = 0`, rejects other majors with `unsupported-version`).
  - Envelope caps (`maxBatchBytes: 32768`, `maxOps: 8` default with outer hard cap 64) advertised in packet `capabilities` (`umpVersion`, `supportedMajor: 0`, `conformance: "L2"`, `extensions`, `limits`).
  - `batchId` idempotency ledger (non-extracted `note` episodes, deterministic hash, returns identical stored receipt; invalid batches do not consume `batchId`) plus replay-safe ops.
  - `requires` gating on envelope and per-op (`unsupported-requirement`, fail closed); unknown `op` -> per-op `unsupported-op`.
  - Per-op aligned `results[]` (`index`, `status`, `id?`, `logicalId?`, `revision?`, `reasonCode`, `message`) alongside legacy `reasons` summary for compatibility.
  - Grounding existence, `verbatimAnchor` substring check, privacy guard, `isFragmentary` gate, verified `actor=user` with fake-user downgrade to `derived` and forced session scope for derived/proposed, state `rejected` -> `NOOP`, salience reason gate for non-user `importance >= 0.8`, duplicate hash -> `NOOP` without importance bump.
  - Metadata-only `UPDATE` (statement/provenance/`logicalId` changes rejected; `extensions` shallow merge; `validUntil` update; non-`updated_at` metadata merge); `SUPERSEDE` multi-target non-deletion + automatic `logicalId` inheritance and `revision` increment (also `ADD` with explicit `logicalId` increments revision); `tags` mapped to native `tags` column, `subtype` and bounded `extensions` (<= 8KB, <= 32 keys, prototype-pollution keys blocked) stored round-trip; `validFrom` metadata support.
- **MCP tools**: `memory_consolidate` and `memory_apply` (13 MCP tools total) with structured `ops` schema hints (`UmpOpMcpSchema`) that don't pre-reject sibling ops; `idempotentHint: true` on `memory_apply`.
- **Source anti-pollution & config**: `capture.extractionMode: "off" | "host"` (default `"off"`; `"host"` archives losslessly and skips parallel keyword writers); `capture.aiDerived` and `capture.qaDerived` default **`false`** (opt-in); harness `synthetic` role & `<background-result>` / `<system-reminder>` envelopes excluded from user voice; `isStatusReportProposal` / `pickApprovableProposal` reject report proposals before candidate creation (no 300-char slicing, >600 chars rejected, nearest-assistant stop); `isStructuralApproval` rejects bare interrogatives and topic-shift commands.

**Context-closure additions (implemented in working tree, uncommitted):**
- `UmpService.consolidate` **remote antecedent window**: scans bounded session user messages (<=120) for named Latin identifiers + recent Han terms, runs per-term indexed `searchEpisodes` (top 6 cues) and merges up to `limits.maxRemoteEpisodes` (8) earlier referent episodes into chronological `window` (remote extras trimmed first under `maxWindowChars` budget), so cross-turn referents outside the near window reach the model.
- Verifier semantic gates in `UmpService`: `hasUnresolvedPronoun` (`unresolved-pronoun` on unbound demonstrative+generic-head phrases like `"那个方案"` while leaving specific modifiers alone), `polarity-mismatch` (`context.polarity="negate"` without negation in statement) and `polarity-flip` (explicit prohibition anchor `先别/不要/never` distilled into a statement with no negation cue).
- Read dedup & context competition in `applyRecallPolicy`: `logicalId` dedup keeping highest `revision`; `slotKey` competition picking one winner **using context-tilted score** (`contextFitBoost` bounded in `[0, 0.3]` default `0.15`, computed from `contextCues`/`target`/`appliesWhen` vs query+evidence entities); applied only after absolute evidence gates pass.
- MCP `memory_search` adds optional top-level `appliesWhen` and `contextState` fields alongside raw hits so an agent searching itself sees applicability metadata without breaking `memory` shape.
- `geoplana setup` `MEMORY_PROTOCOL` template (`src/hooks/install.ts`) updated in English with milestone UMP consolidation guidance (`memory_consolidate` -> `ADD`/`SUPERSEDE`/`NOOP` -> `memory_apply`), forbidding status-report/fragment memories and forbidding double-writing the same decision via both `memory_save` and `memory_apply`. Note: applying this to a host's instruction files requires running `geoplana setup` (not executed on host config automatically).

**Still specified, NOT yet implemented:**
- Standalone `Info` MCP tool (capability discovery is provided via `Consolidate` packet `capabilities` and `Geoplana.ump.capabilities()`);
- `api` background offline extraction runner and `compactionPiggyback` (`ump-ops` block) parser (both optional and off by default);
- Physical `kind`/`strictness` column migration (currently `metadata.umpKind` + mapped `type`);
- Default switchover of `capture.extractionMode` from `"off"` to `"host"` (kept `"off"` by default pending benchmark validation of host-model quality on real host models).

---

## Appendix B. UMP Reference Policy (non-normative defaults)

Reference numbers for geoplana — replaceable and benchmark-gated:

| Knob | Default | Bounds | Application |
|---|---|---|---|
| `ruleBudget` | `1` | `0..5` | `instruction` rule channel per recall |
| `minCoverage` | `0.2` | `0..1` | Direct literal coverage evidence floor |
| `minBridge` | `2` | `1..6` | Corroborated concept bridges for expansion-only hits |
| `implicitCredit` | `true` | boolean | Implicit credit tracking (non-exempt items only) |
| `ignoreWindowTurns` | `1` | `1..10` | User turns to use an injection before ignored |
| `cooldownInjections` | `3` | `1..20` | Consecutive ignored windows before cooldown |
| `cooldownTurns` | `5` | `1..50` | Recall cycles suppressed in cooldown |
| `sessionStartRecentLimit` | `5` | `0..20` | Max non-pinned items in automatic `session-start` bundle |
| `queryContextualization` | `true` | boolean | On-demand deictic query resolution |
| `contextWindowTurns` | `4` | `1..10` | Recent user turns mined for context entities |
| `maxContextTerms` | `6` | `1..16` | Max context entities added to a deictic query |
| `maxOps` (service advertised) | `8` | `1..64` | UMP `Apply` max ops per batch |
| `maxBatchBytes` | `32,768` | bytes | UMP `Apply` max serialized envelope size |
| `maxExtensionBytes` | `8,192` | bytes | Max serialized `extensions` per record |
| `contextFitBoost` | `0.15` | `0..0.3` | Bounded context-fit tilt among evidence-qualified hits (also used for `slotKey` winner selection) |
| `maxRemoteEpisodes` (packet limits) | `8` | integer | Max earlier referent episodes merged into `Consolidate` window |

`looksUsed` cue heuristic: non-stopword Latin identifier token (>=4 chars), >=2 Han 4-grams, or an 8-character span overlap. Conservative by design and never applied to `rule` records.
