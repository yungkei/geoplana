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
  "11 tools registered",
  tools.tools.length === 11 &&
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

const fb = await call("memory_feedback", { id: hits[0].id, useful: true })
check("feedback credits the search that surfaced the memory", fb.creditedRank === 1)

const cap = await call("memory_capture", {
  namespace: "session:s1",
  kind: "tool_event",
  content: 'tool:bash {"command":"npm test"}',
  metadata: { tool: "bash", command: "npm test" },
})
check("capture archives a tool event without mining it", cap.extracted.length === 0)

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
check("bare binary (no mcp arg) serves MCP over piped stdio", bareTools.tools.length === 11)
await bareClient.close()

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? "\nMCP SMOKE OK (self-contained)" : `\n${failures} FAILURES`)
process.exit(failures ? 1 : 0)
