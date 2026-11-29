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

// seed via MCP itself
await call("memory_save", {
  namespace: "global",
  type: "instruction",
  content: "接口返回统一使用 JSON 格式",
  pinned: true,
  importance: 0.9,
})

const bundle = await call("memory_context", { namespaces: ["global"] })
check("context includes pinned memory", bundle.items.length === 1 && bundle.text.includes("JSON"))

const hits = await call("memory_search", {
  query: "JSON 接口",
  includeEpisodes: false,
})
check("search finds seeded memory", hits.length === 1)

const cap = await call("memory_capture", {
  namespace: "session:s1",
  kind: "tool_event",
  content: 'tool:bash {"command":"npm test"}',
  metadata: { tool: "bash", command: "npm test" },
})
check("capture extracts command memory", cap.extracted.length === 1)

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
  "stats reports storage and perf array",
  typeof stats.memories === "number" && Array.isArray(stats.perf),
)

const bench = await call("memory_bench", {})
check(
  "bench returns both modes with mrr",
  bench.dataset.cases > 0 &&
    typeof bench.baseline.mrr === "number" &&
    typeof bench.intent.mrr === "number",
)

await client.close()
rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? "\nMCP SMOKE OK (self-contained)" : `\n${failures} FAILURES`)
process.exit(failures ? 1 : 0)
