import { execSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildFingerprint } from "../build-info.js"

export interface InstallResult {
  agent: string
  written: boolean
  targetPath?: string
  instructionPath?: string
  config?: unknown
  mcpConfig?: McpEntryUpdate
  note: string
}

// ---------------------------------------------------------------------------
// Memory protocol instructions — written into the agent's instructions file
// so the agent knows HOW to use geoplana (read-path assurance).
// Idempotent: the marked block is replaced, never duplicated.
// ---------------------------------------------------------------------------

export const MEMORY_PROTOCOL = `<!-- geoplana:begin -->
## Geoplana Memory Protocol

This environment uses geoplana for persistent memory (MCP server: \`geoplana\`).

- Long-term memories are injected at session start; treat them as ground truth unless the user says otherwise.
- BEFORE making architectural/tooling decisions, call \`memory_search\` to check for prior decisions and preferences.
- WHEN the user makes a self-contained decision, states a preference, or corrects a mistake, call \`memory_save\` (write a complete self-contained sentence and include \`context\` with \`appliesWhen\`/\`target\` when background matters).
- For decisions or preferences emerging inside multi-turn context (anaphora like "that plan", approvals of proposals, replacing an earlier decision): at natural task milestones, consolidate from raw episodes via \`memory_consolidate\` (gives window + related existing + rules + batchId) then \`memory_apply\` with \`ADD\`/\`SUPERSEDE\`/\`NOOP\` ops. Never turn status reports or bare fragments into memories; use \`SUPERSEDE\` to replace outdated ones. Use ONE write path per decision — do not save the same claim via both \`memory_save\` and \`memory_apply\`.
- Scope a memory by how long it should live: omit \`namespace\` and the server picks it — \`global\` for rules about how to work, this project for decisions and preferences about one repository, and pass \`session:<id>\` explicitly for what happened in this conversation.
- If \`memory_save\` returns \`conflicts\`, present them only when the values actually contradict each other, then call \`memory_resolve\` with the user's choice (keep-new / keep-old / keep-both). Shared vocabulary or topical overlap alone is not a conflict - do not interrupt the user for it.
- WHEN a memory surfaced by \`memory_search\` or the \`<geoplana-recall>\` injection turns out to help (or turns out to be noise), call \`memory_feedback\` with that memory's id and \`useful: true|false\` - labeled outcomes are the evidence the self-tuning optimizer learns from.
- For storage usage, latency percentiles and recall outcome counters (zero-hit rate), call \`memory_stats\` with perf=true.
- Wrap anything private in \`<private>...</private>\` — it is never stored.
<!-- geoplana:end -->`

function writeInstructionBlock(path: string): void {
  mkdirSync(dirname(path), { recursive: true })
  let existing = ""
  if (existsSync(path)) existing = readFileSync(path, "utf8")
  // strip the pre-rename block so rerunning setup never leaves duplicates
  existing = existing.replace(/<!-- planaria:begin -->[\s\S]*?<!-- planaria:end -->/, "").trimEnd()
  const blockPattern = /<!-- geoplana:begin -->[\s\S]*?<!-- geoplana:end -->/
  if (blockPattern.test(existing)) {
    existing = existing.replace(blockPattern, MEMORY_PROTOCOL)
  } else {
    existing = `${existing.trimEnd() + (existing.trim() ? "\n\n" : "") + MEMORY_PROTOCOL}\n`
  }
  writeFileSync(path, existing, "utf8")
}

// ---------------------------------------------------------------------------
// claude code: pure settings.json hooks config (zero code)
// ---------------------------------------------------------------------------

function claudeHooksConfig(command = "geoplana"): Record<string, unknown> {
  const cmd = (event: string) => ({
    type: "command",
    command: `${command} hook ${event} --agent claude`,
  })
  return {
    SessionStart: [{ hooks: [cmd("session-start")] }],
    UserPromptSubmit: [{ hooks: [cmd("recall")] }],
    PostToolUse: [{ matcher: "*", hooks: [cmd("turn-end")] }],
    PreCompact: [{ hooks: [cmd("pre-compact")] }],
    SessionEnd: [{ hooks: [cmd("session-end")] }],
  }
}

export function installClaudeCode(opts: { dryRun: boolean }): InstallResult {
  const config = claudeHooksConfig()
  if (opts.dryRun) {
    return {
      agent: "claude-code",
      written: false,
      config: { hooks: config },
      note: "Dry run: the hooks above would be merged into ~/.claude/settings.json.",
    }
  }
  const target = join(homedir(), ".claude", "settings.json")
  mkdirSync(dirname(target), { recursive: true })
  let existing: Record<string, unknown> = {}
  if (existsSync(target)) {
    existing = JSON.parse(readFileSync(target, "utf8")) as Record<string, unknown>
  }
  const hooks = (existing.hooks ?? {}) as Record<string, unknown[]>
  for (const [event, groups] of Object.entries(config)) {
    const current = (hooks[event] ?? []) as Array<Record<string, unknown>>
    // drop pre-rename "planaria hook" entries so the rename never duplicates hooks
    const cleaned = current.filter((g) => !JSON.stringify(g).includes("planaria hook"))
    const already = JSON.stringify(cleaned).includes("geoplana hook")
    hooks[event] = already ? cleaned : [...cleaned, ...(groups as unknown[])]
  }
  existing.hooks = hooks
  writeFileSync(target, `${JSON.stringify(existing, null, 2)}\n`, "utf8")
  // memory protocol instructions so the agent knows how to use geoplana
  const instructionPath = join(homedir(), ".claude", "CLAUDE.md")
  writeInstructionBlock(instructionPath)
  return {
    agent: "claude-code",
    written: true,
    targetPath: target,
    instructionPath,
    note: "Hooks config written (idempotent: rerunning will not duplicate entries).",
  }
}

// ---------------------------------------------------------------------------
// opencode: copy the thin shim plugin into the plugins directory
//
// The shim is dual-generation: its object default export carries setup() for
// the V2 plugin API and server() for the V1 API, so one file adapts to
// whichever generation loads it — there is no per-version artifact to pick.
// Detection below only REPORTS the installed host generation to the user.
// ---------------------------------------------------------------------------

export interface McpEntryUpdate {
  /** path of the host config that was inspected */
  configPath: string
  /** true when the file was rewritten (the host then restarts the server) */
  changed: boolean
  action: "added" | "stamped" | "unchanged" | "unparsable" | "jsonc"
  /** build fingerprint written into the server entry */
  fingerprint: string
}

/**
 * Ensure the host config registers the geoplana MCP server, and stamp it
 * with the fingerprint of the installed build.
 *
 * Two jobs in one write:
 *
 * 1. The MCP entry is what makes the tools available at all, so setup
 *    finishes the wiring instead of only printing a snippet to paste.
 * 2. The MCP server is a long-lived stdio process: it keeps serving the
 *    build it was started with. The host watches its config and restarts the
 *    server when the config content changes, so stamping the build
 *    fingerprint turns "the package was upgraded" into "the server is
 *    restarted onto the new build". Without the stamp an upgrade silently
 *    leaves the running server on the old code.
 *
 * The write is surgical: every other key of the config is preserved, and a
 * config that cannot be parsed (JSONC with comments) is left untouched.
 */
export function ensureOpencodeMcpEntry(
  opts: { configPath?: string; fingerprint?: string } = {},
): McpEntryUpdate {
  const configPath = opts.configPath ?? join(homedir(), ".config", "opencode", "opencode.json")
  const fingerprint = opts.fingerprint ?? buildFingerprint()
  // a host that uses opencode.jsonc would read two configs if we created
  // opencode.json next to it - leave that host alone and report it
  if (!existsSync(configPath) && existsSync(configPath.replace(/\.json$/, ".jsonc"))) {
    return { configPath, changed: false, action: "jsonc", fingerprint }
  }
  let original = ""
  let config: Record<string, unknown> = {}
  if (existsSync(configPath)) {
    original = readFileSync(configPath, "utf8")
    try {
      config = JSON.parse(original) as Record<string, unknown>
    } catch {
      // comments or trailing commas: never rewrite a file we cannot parse
      return { configPath, changed: false, action: "unparsable", fingerprint }
    }
  }
  const mcp = (config.mcp ?? {}) as Record<string, unknown>
  const servers = (mcp.servers ?? {}) as Record<string, unknown>
  // V2 hosts read mcp.servers.<name>, V1 hosts read mcp.<name>; both accept
  // the V1 shape, so an existing entry is stamped where it already lives and
  // a missing one is created in the V1 shape.
  const inV2 = servers.geoplana !== undefined
  const existed = inV2 || mcp.geoplana !== undefined
  const holder = inV2 ? servers : mcp
  const entry = { ...((holder.geoplana ?? {}) as Record<string, unknown>) }
  if (entry.type === undefined) entry.type = "local"
  if (entry.command === undefined) entry.command = ["geoplana", "mcp"]
  // V1 hosts only connect to entries that are explicitly enabled; V2 hosts
  // connect automatically and ignore the field
  if (!inV2 && entry.enabled === undefined) entry.enabled = true
  const environment = { ...((entry.environment ?? {}) as Record<string, string>) }
  const stale = environment.GEOPLANA_BUILD !== fingerprint
  environment.GEOPLANA_BUILD = fingerprint
  entry.environment = environment
  holder.geoplana = entry
  // note: mcp.servers is only touched when it already exists - adding an
  // empty one would make a V1 host read it as a server named "servers"
  config.mcp = mcp
  const serialized = `${JSON.stringify(config, null, 2)}\n`
  const changed = serialized !== original
  if (changed) {
    mkdirSync(dirname(configPath), { recursive: true })
    writeFileSync(configPath, serialized, "utf8")
  }
  return {
    configPath,
    changed,
    action: !existed ? "added" : stale ? "stamped" : "unchanged",
    fingerprint,
  }
}

/**
 * Parse `opencode --version` output into the plugin API generation.
 * V1 prints a bare semver ("1.16.2"); V2 prints "opencode v2.4.2".
 */
export function parseOpencodeGeneration(
  output: string,
): { generation: "V1" | "V2"; version: string } | null {
  const match = output.match(/(\d+)\.\d+\.\d+/)
  if (!match) return null
  const major = Number.parseInt(match[0], 10)
  return { generation: major >= 2 ? "V2" : "V1", version: match[0] }
}

/** Detect the installed opencode host (best effort, never throws). */
function detectOpencode(): { generation: "V1" | "V2"; version: string } | null {
  try {
    // execSync goes through the shell, which resolves .cmd shims on Windows.
    const out = execSync("opencode --version", {
      timeout: 10000,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString("utf8")
      .trim()
    return parseOpencodeGeneration(out)
  } catch {
    return null
  }
}

function opencodeDetectionNote(): string {
  const host = detectOpencode()
  if (!host) {
    return "opencode not found on PATH; the shim supports both generations (V1 >=1.16.2, V2 >=2.0) once installed."
  }
  return `Detected opencode ${host.version} (${host.generation} API); the shim is compatible.`
}

export function installOpencode(opts: { dryRun: boolean }): InstallResult {
  // compiled: dist root; source (vitest/tsx): src/hooks -> ../../dist
  const candidates = ["adapters/opencode/index.js", "../../dist/adapters/opencode/index.js"]
  let shimPath = ""
  for (const rel of candidates) {
    const p = fileURLToPath(new URL(rel, import.meta.url))
    if (existsSync(p)) {
      shimPath = p
      break
    }
  }
  if (opts.dryRun) {
    return {
      agent: "opencode",
      written: false,
      note:
        `Dry run: would copy the shim plugin to ~/.config/opencode/plugins/geoplana.js.\n` +
        `shim source: ${shimPath}\n` +
        `${opencodeDetectionNote()}\n` +
        `Would also ensure the MCP server entry in ~/.config/opencode/opencode.json ` +
        `(build stamp ${buildFingerprint()}), which makes the host restart the MCP server ` +
        `so it serves the installed build.`,
    }
  }
  const targetDir = join(homedir(), ".config", "opencode", "plugins")
  mkdirSync(targetDir, { recursive: true })
  const target = join(targetDir, "geoplana.js")
  if (!shimPath) {
    return {
      agent: "opencode",
      written: false,
      note: "Build artifact dist/adapters/opencode/index.js not found; run npm run build first.",
    }
  }
  copyFileSync(shimPath, target)
  // remove the pre-rename shim so both generations never double-hook
  const legacyShim = join(targetDir, "planaria.js")
  if (existsSync(legacyShim)) rmSync(legacyShim)
  // memory protocol instructions so the agent knows how to use geoplana
  const instructionPath = join(homedir(), ".config", "opencode", "AGENTS.md")
  writeInstructionBlock(instructionPath)
  // register the MCP server and stamp the build, so the host restarts the
  // server onto the installed build instead of serving the old one
  const mcpConfig = ensureOpencodeMcpEntry()
  const manualEntry = ` {"mcp":{"geoplana":{"type":"local","command":["geoplana","mcp"]}}}`
  const mcpNote =
    mcpConfig.action === "unparsable"
      ? `Could not update ${mcpConfig.configPath} (not plain JSON) - add the MCP server manually:${manualEntry}`
      : mcpConfig.action === "jsonc"
        ? `${mcpConfig.configPath.replace(/\.json$/, ".jsonc")} is in use - add the MCP server manually:${manualEntry}`
        : `MCP server entry ${mcpConfig.action} in ${mcpConfig.configPath} ` +
          `(build ${mcpConfig.fingerprint}); the host restarts the MCP server on config change.`
  return {
    agent: "opencode",
    written: true,
    targetPath: target,
    instructionPath,
    mcpConfig,
    note:
      "Shim plugin installed (dual-generation: one file adapts to opencode V1 and V2). " +
      `${opencodeDetectionNote()} ${mcpNote}`,
  }
}
