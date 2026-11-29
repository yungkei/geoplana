import { execSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export interface InstallResult {
  agent: string
  written: boolean
  targetPath?: string
  instructionPath?: string
  config?: unknown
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
- WHEN the user makes a decision, states a preference, or corrects a mistake, call \`memory_save\`.
- If \`memory_save\` returns \`conflicts\`, present them to the user and let them decide; then call \`memory_resolve\` with their choice (keep-new / keep-old / keep-both).
- For search-quality or latency tuning, call \`memory_bench\` (Recall@k, MRR) or \`memory_stats\` with perf=true (latency percentiles).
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
        `Also add the MCP server to opencode.json:` +
        ` {"mcp":{"geoplana":{"type":"local","command":["geoplana","mcp"]}}}`,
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
  return {
    agent: "opencode",
    written: true,
    targetPath: target,
    instructionPath,
    note:
      "Shim plugin installed (dual-generation: one file adapts to opencode V1 and V2). " +
      `${opencodeDetectionNote()} ` +
      "Also add the MCP server to opencode.json: " +
      ' {"mcp":{"geoplana":{"type":"local","command":["geoplana","mcp"]}}}',
  }
}
