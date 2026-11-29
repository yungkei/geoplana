import { existsSync, readFileSync } from "node:fs"
import { recallNamespaces } from "../core/scope.js"

// ---------------------------------------------------------------------------
// Universal hook protocol
// One core handler; every agent wires in via thin/declarative adapters.
// ---------------------------------------------------------------------------

export const HOOK_EVENTS = [
  "session-start",
  "turn-end",
  "pre-compact",
  "recall",
  "session-end",
] as const
export type HookEvent = (typeof HOOK_EVENTS)[number]

/** Normalized payload; agent-specific fields are translated before handling. */
export interface HookPayload {
  sessionId?: string
  projectDir?: string
  namespaces?: string[]
  agent?: string
  userText?: string
  transcript?: string
  /** path to a JSONL transcript file (claude code PreCompact style) */
  transcriptPath?: string
  messages?: Array<{ role?: string; text?: string }>
  toolEvents?: Array<{
    tool?: string
    files?: string[]
    command?: string
    error?: string
  }>
}

export interface HookResult {
  /** plain text for stdout injection (session-start / recall / pre-compact) */
  text?: string
  /** structured info for the caller */
  json?: Record<string, unknown>
}

/**
 * Derive the namespace set for a session: global + project + this session.
 *
 * The project namespace is normalized, so the same repository resolves to
 * one namespace no matter which agent reported it or which separator it
 * used.
 */
export function namespacesFor(projectDir?: string, sessionId?: string): string[] {
  return recallNamespaces(projectDir, sessionId)
}

/**
 * Structured compaction template appended to the agent's compaction prompt
 * (Compact-Bench: structured extraction preserves ~5x more recurring details
 * than freeform summaries).
 */
export const COMPACTION_TEMPLATE = `The compaction summary MUST include these structured sections (required by geoplana):
1. User goals and intent trail (including direction changes)
2. Key decisions with rationale (one per line)
3. Errors and dead ends (failed approaches and why)
4. Files changed manifest (path + operation)
5. Current task status (done / in progress / blocked)
6. Next steps (immediately actionable)`

// ---------------------------------------------------------------------------
// claude code native payload normalization
// (SessionStart/UserPromptSubmit/PostToolUse/PreCompact/SessionEnd stdin JSON)
// ---------------------------------------------------------------------------

export function normalizeClaudePayload(
  event: HookEvent,
  raw: Record<string, unknown>,
): HookPayload {
  const sessionId = (raw.session_id ?? raw.sessionId) as string | undefined
  const projectDir = (raw.cwd ?? raw.projectDir) as string | undefined
  const base: HookPayload = { sessionId, projectDir, agent: "claude-code" }

  switch (event) {
    case "session-start":
    case "session-end":
      return base

    case "recall": {
      const prompt = (raw.prompt ?? "") as string
      return {
        ...base,
        userText: prompt,
        messages: prompt ? [{ role: "user", text: prompt }] : [],
      }
    }

    case "turn-end": {
      const tool = raw.tool_name as string | undefined
      const input = (raw.tool_input ?? {}) as Record<string, unknown>
      const response = raw.tool_response
      const error =
        response && typeof response === "object" && (response as Record<string, unknown>).error
          ? String((response as Record<string, unknown>).error)
          : undefined
      return {
        ...base,
        toolEvents: [
          {
            tool,
            files: extractFiles(input),
            command: typeof input.command === "string" ? input.command : undefined,
            error,
          },
        ],
      }
    }

    case "pre-compact": {
      return {
        ...base,
        transcriptPath: raw.transcript_path as string | undefined,
      }
    }
  }
}

/** Read a JSONL transcript file into a plain-text serialization. */
export function readTranscript(path?: string): string {
  if (!path || !existsSync(path)) return ""
  const out: string[] = []
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue
    try {
      const obj = JSON.parse(line) as Record<string, unknown>
      const msg = (obj.message ?? obj) as Record<string, unknown>
      const role = (msg.role ?? obj.type ?? "unknown") as string
      const content = msg.content
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .map((b) => {
                  const block = b as Record<string, unknown>
                  return (block.text ?? "") as string
                })
                .filter(Boolean)
                .join("\n")
            : ""
      if (text) out.push(`## ${role}\n${text}`)
    } catch {
      // skip unparseable lines
    }
  }
  return out.join("\n\n")
}

function extractFiles(input: Record<string, unknown>): string[] | undefined {
  for (const key of ["file_path", "filePath", "path", "files"]) {
    const value = input[key]
    if (typeof value === "string") return [value]
    if (Array.isArray(value)) {
      return value.filter((v): v is string => typeof v === "string")
    }
  }
  return undefined
}
