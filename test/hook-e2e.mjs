// Hook CLI end-to-end test — fully self-contained:
// creates a fresh GEOPLANA_HOME, seeds its own data, then verifies hook events.
// Requires: npm run build
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "geoplana-hook-e2e-"))
const env = { ...process.env, GEOPLANA_HOME: home }

function run(args, payload) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["dist/cli/index.js", ...args], {
      stdio: ["pipe", "pipe", "inherit"],
      env,
    })
    const chunks = []
    child.stdout.on("data", (c) => chunks.push(c))
    child.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")))
    child.on("error", reject)
    if (payload) child.stdin.write(JSON.stringify(payload))
    child.stdin.end()
  })
}

// --- seed data (self-provisioned, no external state) -------------------------
await run([
  "save", "--namespace", "global", "--type", "decision",
  "--content", "缓存方案确定为 Valkey 而非 Memcached",
  "--importance", "0.9",
])

// --- verify hook events -------------------------------------------------------
let failures = 0
const check = (name, cond) => {
  console.log(cond ? `  OK  ${name}` : `FAIL  ${name}`)
  if (!cond) failures++
}

const start = await run(["hook", "session-start"], { sessionId: "e2e-1", projectDir: "/repo" })
check("session-start injects seeded memory", start.includes("Valkey"))

const recall = await run(["hook", "recall"], {
  sessionId: "e2e-1",
  userText: "缓存方案确定的方案是什么",
})
check("recall returns seeded memory", recall.includes("Valkey"))

const recallClaude = await run(["hook", "recall", "--agent", "claude"], {
  session_id: "e2e-1",
  cwd: "/repo",
  prompt: "缓存方案确定的方案是什么",
})
check(
  "claude dialect wraps recall in hookSpecificOutput",
  recallClaude.includes("hookSpecificOutput") && recallClaude.includes("Valkey"),
)

const turnEnd = await run(["hook", "turn-end"], {
  sessionId: "e2e-1",
  toolEvents: [{ tool: "bash", command: "npm test" }],
})
check("turn-end captures tool events", turnEnd.includes('"captured":1'))

const preCompact = await run(["hook", "pre-compact"], {
  sessionId: "e2e-1",
  transcript: "## user\nsome discussion\n\n## assistant\nsome reply",
})
check("pre-compact returns structured template", preCompact.includes("structured sections"))

rmSync(home, { recursive: true, force: true })
console.log(failures === 0 ? "\nHOOK E2E OK (self-contained)" : `\n${failures} FAILURES`)
process.exit(failures ? 1 : 0)
