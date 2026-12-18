/**
 * geoplana shim for opencode.
 *
 * This file contains NO business logic: it only translates opencode's
 * in-process plugin events into `geoplana hook <event>` external command
 * calls — exactly the same universal hook core that claude code uses via
 * declarative settings.json hooks.
 *
 * Entrypoint shape (one file, both generations):
 * - opencode V1 loads `default` and, when it is an object, calls `server()`
 *   (verified in the V1 loader: `readV1Plugin` accepts an object carrying
 *   `id` + `server()` from 1.16.2 on, before falling back to legacy calls).
 * - opencode V2 decodes `default` as `{ id, setup }` (its schema rejects
 *   function exports outright: "Expected object") and calls `setup(ctx)`.
 * Shipping `{ id, setup, server }` therefore satisfies both hosts; the
 * default export is never invoked as a function.
 *
 * The shim never throws: a memory failure must not break a coding session.
 * Set GEOPLANA_DEBUG=1 to log failures to stderr.
 */
import { spawn } from "node:child_process"

// ---------------------------------------------------------------------------
// universal hook invocation
// ---------------------------------------------------------------------------

interface HookOutput {
  text?: string | null
  [key: string]: unknown
}

function hookCommand(): string[] {
  // PLANARIA_CMD: legacy env name from before the geoplana rename
  const cmd = process.env.GEOPLANA_CMD ?? process.env.PLANARIA_CMD ?? "geoplana"
  return cmd.split(" ")
}

function runHook(event: string, payload: Record<string, unknown>): Promise<HookOutput | null> {
  return new Promise((resolve) => {
    const [bin, ...prefix] = hookCommand()
    const child = spawn(bin!, [...prefix, "hook", event], {
      stdio: ["pipe", "pipe", debugEnabled() ? "inherit" : "ignore"],
      env: { ...process.env },
    })
    let settled = false
    const done = (out: HookOutput | null) => {
      if (!settled) {
        settled = true
        resolve(out)
      }
    }
    const timer = setTimeout(() => {
      child.kill()
      done(null)
    }, 20000)

    const chunks: Buffer[] = []
    child.stdout.on("data", (c) => chunks.push(c as Buffer))
    child.on("error", () => {
      clearTimeout(timer)
      done(null)
    })
    child.on("close", () => {
      clearTimeout(timer)
      const text = Buffer.concat(chunks).toString("utf8").trim()
      if (!text) return done(null)
      try {
        done(JSON.parse(text) as HookOutput)
      } catch {
        done({ text })
      }
    })
    child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}

// ---------------------------------------------------------------------------
// opencode structural types (defensive, minimal)
// ---------------------------------------------------------------------------

interface Part {
  type: string
  text?: string
  tool?: string
  state?: { input?: Record<string, unknown> }
}

/** V1 client / V2 context-hook message: { info, parts }. */
interface Message {
  info?: { id?: string; role?: string; sessionID?: string }
  parts?: Part[]
}

/** V2 `ctx.session.context()` message: flat tagged record. */
interface FlatMessage {
  id?: string
  type?: string
  role?: string
  text?: string
  content?: Array<{ type?: string; text?: string; name?: string; state?: { input?: unknown } }>
}

interface ToolEvent {
  tool?: string
  files?: string[]
  command?: string
  error?: string
}

interface OpencodeClient {
  session: {
    messages(input: { path: { id: string } }): Promise<{ data?: Message[] }>
  }
}

/** V1 plugin input (also what V1 `server()` receives). */
interface PluginContext {
  client: OpencodeClient
  directory?: string
  session?: { hook?: (name: string, fn: (event: unknown) => unknown) => void }
}

/** V2 hook event bases: `context` / `compaction` share the request shape. */
interface V2SessionRequestEvent {
  sessionID?: string
  system?: Array<{ type?: string; text?: string }>
  /** v1: { info, parts } | v2: flat { type, text, content } — both occur */
  messages?: Array<Message | FlatMessage>
}

interface V2SessionDomain {
  hook(name: string, callback: (input: never) => Promise<void>): Promise<unknown> | undefined
  context(input: { sessionID: string }): Promise<FlatMessage[]>
}

/** V2 plugin context (promise API) — only what the shim uses. */
interface V2PluginContext {
  location?: { directory?: string }
  options?: unknown
  session?: V2SessionDomain
}

// ---------------------------------------------------------------------------

// PLANARIA_DEBUG / PLANARIA_RECALL: legacy env names from before the rename
const debugEnabled = () => Boolean(process.env.GEOPLANA_DEBUG ?? process.env.PLANARIA_DEBUG)

/**
 * Per-turn recall is ON by default: a fresh install must not silently miss
 * the recall evidence the self-tuning gate needs (GEOPLANA_RECALL=1 to
 * enable was opt-in, and nobody sets it). GEOPLANA_RECALL=0 opts out;
 * PLANARIA_RECALL is the legacy name from before the rename.
 */
export function perTurnRecallEnabled(env: Record<string, string | undefined>): boolean {
  return (env.GEOPLANA_RECALL ?? env.PLANARIA_RECALL) !== "0"
}

const debug = (...args: unknown[]) => {
  if (debugEnabled()) console.error("[geoplana]", ...args)
}

function messageText(m: Message | FlatMessage): string {
  const v1 = m as Message
  if (Array.isArray(v1.parts)) {
    return v1.parts
      .filter((p) => p.type === "text" && p.text)
      .map((p) => p.text!)
      .join("\n")
  }
  const flat = m as FlatMessage
  return [
    flat.text,
    ...(flat.content ?? []).filter((c) => c.type === "text" && c.text).map((c) => c.text!),
  ]
    .filter(Boolean)
    .join("\n")
}

/**
 * Serialize a transcript for the pre-compact archive. Shape-agnostic:
 * V1 messages are `{ info: { role }, parts }`, V2 messages are flat
 * `{ type/role, text, content }` — both must survive compaction, or the
 * rescue archive is just "## unknown" lines (OpenCode v2 bug, 2026-12-18).
 */
export function serializeTranscript(messages: Array<Message | FlatMessage>): string {
  return messages
    .map((m) => {
      const v1 = m as Message
      const flat = m as FlatMessage
      const hasParts = Array.isArray(v1.parts)
      const role = v1.info?.role ?? flat.role ?? flat.type ?? "unknown"
      const text = hasParts
        ? messageText(v1)
        : [
            flat.text,
            ...(flat.content ?? []).filter((c) => c.type === "text" && c.text).map((c) => c.text!),
          ]
            .filter(Boolean)
            .join("\n")
      const toolLines = hasParts
        ? (v1.parts ?? [])
            .filter((p) => p.type === "tool")
            .map((p) => `[tool:${p.tool ?? "?"}] ${JSON.stringify(p.state?.input ?? {})}`)
        : (flat.content ?? [])
            .filter((c) => c.type === "tool")
            .map((c) => `[tool:${c.name ?? "?"}] ${JSON.stringify(c.state?.input ?? {})}`)
      return [`## ${role}`, text, toolLines.join("\n")].filter(Boolean).join("\n")
    })
    .join("\n\n")
}

function lastUserMessage(
  messages: Array<Message | FlatMessage>,
): Message | FlatMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    const role = (m as Message).info?.role ?? (m as FlatMessage).role ?? (m as FlatMessage).type
    if (role === "user") return m
  }
  return undefined
}

function inject(output: { messages: Array<Message | FlatMessage> }, text: string): void {
  const target = lastUserMessage(output.messages)
  if (!target) return
  const v1 = target as Message
  if (v1.info !== undefined || v1.parts !== undefined) {
    v1.parts = v1.parts ?? []
    v1.parts.unshift({ type: "text", text })
    return
  }
  const flat = target as FlatMessage
  flat.content = flat.content ?? []
  flat.content.unshift({ type: "text", text })
}

function extractFiles(input: Record<string, unknown>): string[] | undefined {
  for (const key of ["filePath", "file_path", "path", "files"]) {
    const value = input[key]
    if (typeof value === "string") return [value]
    if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string")
  }
  return undefined
}

function toolEventFromInput(tool: string | undefined, input: unknown): ToolEvent {
  const rec = (input ?? {}) as Record<string, unknown>
  return {
    tool,
    files: extractFiles(rec),
    command: typeof rec.command === "string" ? rec.command : undefined,
  }
}

/** Map a flat V2 message to capture payload entries (role text + tool events). */
function flatToPayload(m: FlatMessage): { text?: string; role?: string; tools: ToolEvent[] } {
  const role = m.type ?? m.role
  const tools: ToolEvent[] = []
  if (m.type === "user" || m.type === "system") {
    return { role, text: m.text, tools }
  }
  const content = m.content ?? []
  const texts: string[] = []
  if (m.text) texts.push(m.text)
  for (const item of content) {
    if (item.type === "text" && item.text) texts.push(item.text)
    if (item.type === "tool") tools.push(toolEventFromInput(item.name, item.state?.input))
  }
  return { role, text: texts.join("\n"), tools }
}

/** Shared per-session state for one loaded plugin instance (V1 or V2). */
function createSessionState() {
  const injected = new Set<string>()
  const lastCaptured = new Map<string, string>()

  async function sessionStartInject(
    sessionId: string,
    output: { messages: Array<Message | FlatMessage> },
    projectDir?: string,
  ): Promise<void> {
    if (injected.has(sessionId)) return
    injected.add(sessionId)
    const result = await runHook("session-start", { sessionId, projectDir })
    if (result?.text) inject(output, result.text)
  }

  async function recallInject(
    sessionId: string,
    output: { messages: Array<Message | FlatMessage> },
    projectDir?: string,
  ): Promise<void> {
    if (!perTurnRecallEnabled(process.env)) return
    const userText = messageText(lastUserMessage(output.messages) ?? {})
    if (userText.length < 8) return
    const result = await runHook("recall", { sessionId, projectDir, userText })
    if (result?.text) inject(output, result.text)
  }

  /** Slice not-yet-seen messages (shared by V1 idle and V2 idle paths). */
  function freshSlice<T>(
    items: T[],
    idOf: (item: T) => string | undefined,
    sessionId: string,
  ): T[] {
    const seen = lastCaptured.get(sessionId)
    const start = seen ? items.findIndex((item) => idOf(item) === seen) + 1 : 0
    const fresh = items.slice(Math.max(start, 0)).slice(-10)
    const last = items.length > 0 ? idOf(items[items.length - 1] as T) : undefined
    if (last) lastCaptured.set(sessionId, last)
    return fresh
  }

  return { injected, sessionStartInject, recallInject, freshSlice }
}

// ---------------------------------------------------------------------------
// V1: hooks object returned from `server(input, options)`
// ---------------------------------------------------------------------------

export async function createGeoplanaPlugin(ctx: PluginContext) {
  const projectDir = ctx.directory
  const state = createSessionState()
  debug("v1 server() entry, projectDir:", projectDir)

  async function turnEnd(sessionId: string): Promise<void> {
    const res = await ctx.client.session.messages({ path: { id: sessionId } })
    const messages = res.data ?? []
    const fresh = state.freshSlice(messages, (m) => m.info?.id, sessionId)

    const payloadMessages: Array<{ role?: string; text?: string }> = []
    const toolEvents: ToolEvent[] = []
    for (const m of fresh) {
      const text = messageText(m)
      if (text.trim()) payloadMessages.push({ role: m.info?.role, text })
      for (const part of m.parts ?? []) {
        if (part.type !== "tool") continue
        toolEvents.push(toolEventFromInput(part.tool, part.state?.input))
      }
    }
    await runHook("turn-end", { sessionId, projectDir, messages: payloadMessages, toolEvents })
  }

  const v1Hooks = {
    "experimental.chat.messages.transform": async (
      _input: Record<string, never>,
      output: { messages: Message[] },
    ) => {
      try {
        const sid = output.messages.find((m) => m.info?.sessionID)?.info?.sessionID
        if (!sid) return
        await state.sessionStartInject(sid, output, projectDir)
        await state.recallInject(sid, output, projectDir)
      } catch (err) {
        debug("messages.transform failed:", err)
      }
    },

    "experimental.session.compacting": async (
      input: { sessionID?: string },
      output: { context: string[]; prompt?: string },
    ) => {
      try {
        if (!input.sessionID) return
        const res = await ctx.client.session.messages({ path: { id: input.sessionID } })
        const transcript = serializeTranscript(res.data ?? [])
        const result = await runHook("pre-compact", {
          sessionId: input.sessionID,
          projectDir,
          transcript,
        })
        if (result?.text) output.context.push(result.text)
      } catch (err) {
        debug("compacting hook failed:", err)
      }
    },

    event: async ({ event }: { event: { type: string; properties?: Record<string, unknown> } }) => {
      try {
        if (event.type !== "session.idle") return
        const sid =
          (event.properties?.sessionID as string | undefined) ??
          (event.properties?.id as string | undefined)
        if (!sid) return
        await turnEnd(sid)
      } catch (err) {
        debug("event hook failed:", err)
      }
    },
  }

  return v1Hooks
}

// ---------------------------------------------------------------------------
// V2: `setup(ctx)` — ctx.session.hook / ctx.session.context (promise API)
// ---------------------------------------------------------------------------

async function setupV2(ctx: V2PluginContext): Promise<void> {
  const projectDir = ctx.location?.directory
  const state = createSessionState()

  const session = ctx.session
  if (!session || typeof session.hook !== "function") {
    debug("v2 setup: session domain unavailable; hooks not registered")
    return
  }

  // context: runs immediately before each model request — inject memories.
  await session.hook("context", async (input: never) => {
    const event = input as unknown as V2SessionRequestEvent
    try {
      const sid = event.sessionID
      if (!sid || !event.messages) return
      const output = { messages: event.messages }
      await state.sessionStartInject(sid, output, projectDir)
      await state.recallInject(sid, output, projectDir)
    } catch (err) {
      debug("v2 context hook failed:", err)
    }
  })

  // compaction: archive the transcript and append the structured template.
  await session.hook("compaction", async (input: never) => {
    const event = input as unknown as V2SessionRequestEvent
    try {
      const sid = event.sessionID
      if (!sid) return
      const transcript = serializeTranscript(event.messages ?? [])
      const result = await runHook("pre-compact", { sessionId: sid, projectDir, transcript })
      if (result?.text && event.system) {
        event.system.push({ type: "text", text: result.text })
      }
    } catch (err) {
      debug("v2 compaction hook failed:", err)
    }
  })

  // experimental.idle: turn finished — capture fresh messages into memory.
  await session.hook("experimental.idle", async (input: never) => {
    const event = input as unknown as { sessionID?: string }
    try {
      const sid = event.sessionID
      if (!sid || typeof session.context !== "function") return
      const flat = await session.context({ sessionID: sid })
      const fresh = state.freshSlice(flat, (m) => m.id, sid)
      const payloadMessages: Array<{ role?: string; text?: string }> = []
      const toolEvents: ToolEvent[] = []
      for (const m of fresh) {
        const mapped = flatToPayload(m)
        if (mapped.text?.trim()) payloadMessages.push({ role: mapped.role, text: mapped.text })
        for (const t of mapped.tools) toolEvents.push(t)
      }
      if (payloadMessages.length === 0 && toolEvents.length === 0) return
      await runHook("turn-end", {
        sessionId: sid,
        projectDir,
        messages: payloadMessages,
        toolEvents,
      })
    } catch (err) {
      debug("v2 idle hook failed:", err)
    }
  })

  debug("v2 setup complete, projectDir:", projectDir)
}

// ---------------------------------------------------------------------------
// dual-generation entrypoint
// ---------------------------------------------------------------------------

const geoplana = {
  id: "geoplana",
  setup: setupV2,
  server: createGeoplanaPlugin,
}

// opencode V1 reads `default` (object with server()), V2 validates { id, setup }.
export default geoplana
export { geoplana as Geoplana }
