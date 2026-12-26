// MCP server end-to-end smoke — fully self-contained:
// spawns the MCP server against a fresh GEOPLANA_HOME and exercises the tools.
// Requires: npm run build
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const home = mkdtempSync(join(tmpdir(), "geoplana-mcp-smoke-"))

const transport = new StdioClientTransport({
  command: "node",
  args: ["dist/cli/index.js", "mcp"],
  stderr: "inherit",
  env: { ...process.env, GEOPLANA_HOME: home },
})
const client = new Client({ name: "mcp-smoke", version: "0.0.1" })
await client.connect(transport)

let failures = 0
const check = (name, cond) => {
  console.log(cond ? `  OK  ${name}` : `FAIL  ${name}`)
  if (!cond) failures++
}
const call = async (tool, args) => {
  const result = await client.callTool({ name: tool, arguments: args })
  return JSON.parse(result.content[0].text)
}

const tools = await client.listTools()
check(
  "13 tools registered",
  tools.tools.length === 13 &&
    tools.tools.every((t) => t.name.startsWith("memory_")),
)
// registry metadata hygiene (glama score): every tool has an annotated
// title and every input property carries a human-readable description
check(
  "all tools have annotated titles and fully-described inputs",
  tools.tools.every(
    (t) =>
      typeof t.annotations?.title === "string" &&
      typeof t.annotations?.readOnlyHint === "boolean" &&
      typeof t.annotations?.destructiveHint === "boolean" &&
      typeof t.annotations?.idempotentHint === "boolean" &&
      typeof t.annotations?.openWorldHint === "boolean" &&
      Object.values(t.inputSchema?.properties ?? {}).every(
        (p) => typeof p.description === "string",
      ),
  ),
)

// seed via MCP itself
await call("memory_save", {
  namespace: "global",
  type: "instruction",
  content: "接口返回统一使用 JSON 格式",
  pinned: true,
  importance: 0.9,
})

// namespace is optional: the server picks the scope that matches the type
const scoped = await call("memory_save", {
  type: "decision",
  content: "scope default: decisions belong to the current project",
})
check(
  "memory_save without a namespace picks the project scope",
  typeof scoped.memory?.namespace === "string" &&
    scoped.memory.namespace.startsWith("project:"),
)
check(
  "an explicit namespace is still honoured",
  (await call("memory_save", { namespace: "global", type: "fact", content: "explicit namespace" }))
    .memory?.namespace === "global",
)

const bundle = await call("memory_context", { namespaces: ["global"] })
check("context includes pinned memory", bundle.items.length === 1 && bundle.text.includes("JSON"))

const hits = await call("memory_search", {
  query: "JSON 接口",
  includeEpisodes: false,
})
// the top hit must be the seeded memory itself; extra hits are allowed:
// the context ring surfaces capture-order neighbours of a strong hit at
// a discounted score (branch "ctx"), so an exact length of 1 is stale
check(
  "search finds seeded memory",
  hits.length >= 1 && hits[0]?.memory?.content === "接口返回统一使用 JSON 格式",
)
check(
  "memory_search exposes applicability context fields",
  hits.every((h) => h && "appliesWhen" in h && "contextState" in h),
)

const fb = await call("memory_feedback", { id: hits[0].id, useful: true })
check("feedback credits the search that surfaced the memory", fb.creditedRank === 1)

const cap = await call("memory_capture", {
  namespace: "session:s1",
  kind: "tool_event",
  content: 'tool:bash {"command":"npm test"}',
  metadata: { tool: "bash", command: "npm test" },
})
check("capture archives a tool event without mining it", cap.extracted.length === 0)

// UMP two-tool consolidation + idempotency over real MCP stdio
const msgCap = await call("memory_capture", {
  namespace: "session:ump-s",
  sessionId: "ump-s",
  kind: "message",
  content: "user: We decided to use ZephyrMcpCache for local caching",
  metadata: { role: "user", projectDir: "/ump-project" },
})
const pkt = await call("memory_consolidate", { sessionId: "ump-s", windowSize: 10 })
check(
  "memory_consolidate returns a bounded packet with batchId and window",
  pkt.umpVersion === "0.1" &&
    typeof pkt.batchId === "string" &&
    pkt.window.some((w) => w.id === msgCap.episode.id) &&
    Array.isArray(pkt.rules) &&
    pkt.capabilities?.limits?.maxOps >= 1,
)
const applyToolInfo = tools.tools.find((t) => t.name === "memory_apply")
check(
  "memory_apply advertises structured ops item schema hints",
  Boolean(applyToolInfo?.inputSchema?.properties?.ops?.items?.properties?.op),
)
const applyArgs = {
  umpVersion: "0.1",
  batchId: pkt.batchId,
  ops: [
    {
      op: "ADD",
      record: {
        kind: "decision",
        statement: "Local cache engine is ZephyrMcpCache",
        context: { appliesWhen: "local caching" },
        provenance: {
          sourceEpisodeIds: [msgCap.episode.id],
          actor: "user",
          extraction: "host-model",
          verbatimAnchor: "We decided to use ZephyrMcpCache",
        },
      },
    },
  ],
}
const applied1 = await call("memory_apply", applyArgs)
const applied2 = await call("memory_apply", applyArgs)
check(
  "memory_apply commits verified op and replays idempotently by batchId",
  applied1.applied === 1 &&
    applied2.applied === 1 &&
    JSON.stringify(applied1) === JSON.stringify(applied2),
)

const resolveErr = await client
  .callTool({
    name: "memory_resolve",
    arguments: { newId: "nope", oldId: "nope", action: "keep-new" },
  })
  .then((r) => r.isError)
  .catch(() => true)
check("resolve with unknown ids errors cleanly", resolveErr === true)

const stats = await call("memory_stats", { perf: true, days: 30 })
check(
  "stats reports storage and perf events",
  typeof stats.memories === "number" && Array.isArray(stats.perf?.events),
)
check(
  "stats reports the running build",
  typeof stats.build?.version === "string" && "stamp" in stats.build,
)
check(
  "stats includes the recall quality report",
  typeof stats.quality?.queryLog?.total === "number" &&
    typeof stats.quality?.valueAudit?.d3 === "number",
)

await client.close()

// the bare-binary fallback (2026-12-12 glama instance failure): MCP
// clients that spawn `geoplana` with NO arguments must still get a
// server over piped stdio, not a usage printout and a dead connection.
const bareTransport = new StdioClientTransport({
  command: "node",
  args: ["dist/cli/index.js"], // deliberately NO "mcp" argument
  stderr: "inherit",
  env: { ...process.env, GEOPLANA_HOME: home },
})
const bareClient = new Client({ name: "mcp-bare-smoke", version: "0.0.1" })
await bareClient.connect(bareTransport)
const bareTools = await bareClient.listTools()
check("bare binary (no mcp arg) serves MCP over piped stdio", bareTools.tools.length === 13)
await bareClient.close()

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? "\nMCP SMOKE OK (self-contained)" : `\n${failures} FAILURES`)
process.exit(failures ? 1 : 0)
