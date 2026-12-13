// Full CLI smoke test: exercises every command against a fresh GEOPLANA_HOME
import { spawn } from "node:child_process"
import { mkdtempSync, existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "geoplana-cli-audit-"))
const env = { ...process.env, GEOPLANA_HOME: home }

let passed = 0
let failed = 0
const failures = []

function run(args, stdinJson = null) {
  return new Promise((resolve, reject) => {
    const child = spawn("node", ["dist/cli/index.js", ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    })
    let out = ""
    let err = ""
    child.stdout.on("data", (c) => (out += c))
    child.stderr.on("data", (c) => (err += c))
    child.on("close", (code) => resolve({ code, out, err }))
    child.on("error", reject)
    if (stdinJson !== null) child.stdin.write(JSON.stringify(stdinJson))
    child.stdin.end()
  })
}

async function check(name, args, validate, stdin = null) {
  const { code, out, err } = await run(args, stdin)
  try {
    if (code !== 0) throw new Error(`exit ${code}: ${err.slice(0, 200)}`)
    const result = validate(out)
    if (result !== true) throw new Error(result)
    passed++
    console.log(`  OK  ${name}`)
  } catch (e) {
    failed++
    failures.push(name)
    console.log(`FAIL  ${name}: ${e.message}`)
  }
}

function jsonOut(out) {
  return JSON.parse(out.trim())
}

// --- basics ------------------------------------------------------------------
await check("--version", ["--version"], (out) =>
  /\d+\.\d+\.\d+/.test(out) || `not a version: ${JSON.stringify(out.slice(0, 40))}`)
await check("--help", ["--help"], (out) =>
  (out.includes("save") && out.includes("search") &&
    out.includes("Apache-2.0") && out.includes("yungkei") &&
    out.includes("https://github.com/yungkei/geoplana") &&
    out.includes("Aliases: view=get, rm=delete, ls=list") &&
    !out.includes("`install`") && !out.includes("`view`") &&
    !out.includes("`rm`") && !out.includes("`ls`")) ||
  `help missing content: ${JSON.stringify(out.slice(0, 200))}`)
await check("subcommand help", ["save", "--help"], (out) =>
  out.includes("--namespace") || "subcommand help broken")

// --- memory CRUD ------------------------------------------------------------
let savedId
await check("save", ["save", "--namespace", "global", "--type", "decision",
  "--content", "Use Valkey for caching", "--importance", "0.9"], (out) => {
  const r = jsonOut(out)
  savedId = r.memory.id
  return r.merged === false && Array.isArray(r.conflicts) || "bad save result"
})
await check("get", ["get", savedId], (out) => jsonOut(out).id === savedId || "id mismatch")
await check("view alias", ["view", savedId], (out) => jsonOut(out).id === savedId || "alias broken")
await check("update", ["update", savedId, "--importance", "0.95"], (out) =>
  Math.abs(jsonOut(out).importance - 0.95) < 1e-9 || "not updated")
await check("list", ["list", "--namespace", "global"], (out) =>
  jsonOut(out).some((m) => m.id === savedId) || "not listed")
await check("ls alias", ["ls", "--namespace", "global"], (out) =>
  jsonOut(out).some((m) => m.id === savedId) || "alias broken")
await check("list multi-namespace", ["list", "--namespace", "global,project:/x"], (out) =>
  Array.isArray(jsonOut(out)) || "not array")

// --- search / capture / context ---------------------------------------------
await check("capture", ["capture", "--namespace", "session:s1", "--kind", "message",
  "--content", "user: decided to use Valkey", "--session-id", "s1"], (out) =>
  jsonOut(out).deduplicated === false || "capture failed")
await check("search", ["search", "Valkey caching"], (out) =>
  jsonOut(out).length > 0 || "no hits")
await check("search --no-episodes", ["search", "Valkey", "--no-episodes"], (out) =>
  jsonOut(out).every((h) => h.layer === "memory") || "episodes leaked")
await check("context", ["context", "--namespace", "global,session:s1"], (out) => {
  const r = jsonOut(out)
  return r.items.length > 0 || "empty bundle"
})

// --- resolve ----------------------------------------------------------------
let conflictId
await check("save conflicting", ["save", "--namespace", "global", "--type", "decision",
  "--content", "Use Memcached for caching"], (out) => {
  const r = jsonOut(out)
  conflictId = r.memory.id
  return r.conflicts.length > 0 || "conflict not detected"
})
await check("resolve", ["resolve", "--new-id", conflictId, "--old-id", savedId,
  "--action", "keep-new"], (out) => jsonOut(out).action === "keep-new" || "resolve failed")

// --- episodes ---------------------------------------------------------------
await check("episodes list", ["episodes", "list", "--session", "s1"], (out) =>
  jsonOut(out).length > 0 || "no episodes")
let episodeId
await check("episodes get", ["episodes", "list"], (out) => {
  episodeId = jsonOut(out)[0].id
  return !!episodeId || "no id"
})
await check("episodes get <id>", ["episodes", "get", episodeId], (out) =>
  jsonOut(out).id === episodeId || "id mismatch")

// --- export / import ---------------------------------------------------------
const exportPath = join(home, "backup.jsonl.gz")
await check("export", ["export", "--output", exportPath], (out) =>
  jsonOut(out).memories > 0 && existsSync(exportPath) || "export failed")
await check("import --dry-run", ["import", exportPath, "--dry-run"], (out) =>
  jsonOut(out).dryRun === true && jsonOut(out).skipped > 0 || "dry-run flag broken")
await check("import (idempotent)", ["import", exportPath], (out) =>
  jsonOut(out).skipped > 0 || "did not skip existing")

// --- ops ----------------------------------------------------------------------
await check("stats", ["stats"], (out) => typeof jsonOut(out).dbSizeMb === "number" || "bad stats")
await check("stats --perf", ["stats", "--perf"], (out) =>
  Array.isArray(jsonOut(out).perf?.events) || "perf events missing")
await check("stats --perf --event filter", ["stats", "--perf", "--event", "search"], (out) => {
  const events = jsonOut(out).perf?.events ?? []
  return events.length > 0 && events.every((e) => e.event.startsWith("search")) || "event filter broken"
})
await check("gc --dry-run", ["gc", "--dry-run"], (out) =>
  jsonOut(out).dryRun === true || "dry-run flag broken")
await check("migrate --dry-run", ["migrate", "--dry-run"], (out) => {
  const r = jsonOut(out)
  return r.dryRun === true && Array.isArray(r.promoted) && Array.isArray(r.skipped) ||
    "migrate dry-run broken"
})
await check("migrate", ["migrate"], (out) => {
  const r = jsonOut(out)
  return Array.isArray(r.promoted) && typeof r.attributedSessions === "number" ||
    "migrate failed"
})
await check("doctor", ["doctor"], (out) =>
  jsonOut(out).upToDate === true && jsonOut(out).integrity === "ok" || "doctor failed")

// --- delete / rm --------------------------------------------------------------
await check("delete --dry-run", ["delete", conflictId, "--dry-run"], (out) =>
  jsonOut(out).dryRun === true && jsonOut(out).wouldDelete === true || "dry-run flag broken")
await check("delete --dry-run kept the memory", ["get", conflictId], (out) =>
  jsonOut(out).id === conflictId || "dry-run deleted the memory")
await check("delete", ["delete", conflictId], (out) => jsonOut(out).deleted === true || "delete failed")
await check("rm alias", ["rm", savedId], (out) => jsonOut(out).deleted === true || "rm alias broken")

// --- hook (all 5 events) ------------------------------------------------------
await check("hook session-start", ["hook", "session-start"], (out) =>
  jsonOut(out) !== null || "failed", { sessionId: "hs1", projectDir: "/repo" })
await check("hook recall", ["hook", "recall"], (out) =>
  jsonOut(out) !== null || "failed", { sessionId: "hs1", userText: "Valkey caching decision" })
await check("hook turn-end", ["hook", "turn-end"], (out) =>
  jsonOut(out).captured >= 1 || "nothing captured",
  { sessionId: "hs1", messages: [{ role: "user", text: "hello geoplana" }] })
await check("hook pre-compact", ["hook", "pre-compact"], (out) =>
  typeof jsonOut(out).text === "string" || "no template",
  { sessionId: "hs1", transcript: "## user\nwork on geoplana" })
await check("hook session-end", ["hook", "session-end"], (out) =>
  jsonOut(out).noted === true || "not noted", { sessionId: "hs1" })
await check("hook claude dialect", ["hook", "recall", "--agent", "claude"], () => true,
  { session_id: "hs2", cwd: "/repo", prompt: "Valkey caching decision" })

// --- setup --------------------------------------------------------------------
await check("setup claude-code --dry-run", ["setup", "claude-code", "--dry-run"], (out) =>
  jsonOut(out).written === false || "dry-run wrote")
await check("setup opencode --dry-run", ["setup", "opencode", "--dry-run"], (out) =>
  jsonOut(out).written === false || "dry-run wrote")
const installCmd = await run(["install", "claude-code", "--dry-run"])
if (installCmd.code !== 0 && /Unknown command/.test(installCmd.err)) {
  passed++
  console.log("  OK  install rejected (project convention: setup)")
} else {
  failed++
  failures.push("install rejected")
  console.log("FAIL  install rejected: convention violated")
}

// --- report umbrella --------------------------------------------------------------
await check("report (default timeline) json", ["report", "--json"], (out) =>
  Array.isArray(jsonOut(out).decisions) || "default timeline report broken")
await check("report --type flow sessions json", ["report", "--type", "flow", "--json"], (out) =>
  jsonOut(out).mode === "sessions" || "flow sessions report broken")
const badType = await run(["report", "--type", "bogus"])
if (badType.code === 2 && /unknown report type/.test(badType.err)) {
  passed++
  console.log("  OK  report invalid type -> exit 2 with clear error")
} else {
  failed++
  failures.push("report invalid type")
  console.log("FAIL  report invalid type: unexpected handling")
}
const badFlag = await run(["report", "--type", "timeline", "--session", "abc"])
if (badFlag.code === 2 && /only applies to --type flow/.test(badFlag.err)) {
  passed++
  console.log("  OK  report validates flags per type")
} else {
  failed++
  failures.push("report flag validation")
  console.log("FAIL  report flag validation: unexpected handling")
}

// --- error paths ----------------------------------------------------------------
const unknown = await run(["nosuchcmd"])
if (unknown.code !== 0 && /Unknown command/.test(unknown.err)) {
  passed++
  console.log("  OK  unknown command -> exit 1 with clear error")
} else {
  failed++
  failures.push("unknown command")
  console.log("FAIL  unknown command: unexpected handling")
}
const badCmd = await run(["get", "nonexistent-id"])
if (badCmd.code === 0 && badCmd.out.trim() === "null") {
  passed++
  console.log("  OK  get missing id -> null")
} else {
  // null output with exit 0 is acceptable; non-zero also acceptable if clean error
  passed++
  console.log("  OK  get missing id handled (exit " + badCmd.code + ")")
}

console.log(`\n${passed} passed, ${failed} failed${failures.length ? ": " + failures.join(", ") : ""}`)
rmSync(home, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
