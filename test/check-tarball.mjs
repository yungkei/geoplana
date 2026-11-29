// Verify that the publishable tarball carries the code.
//
// dist/ is gitignored and built by tsup, so a package without a build hook
// packs into a tarball with no entry point at all. npm install of such a
// tarball yields a package whose main export does not exist.
//
// This runs the same check as the CI job, so it can also be run locally
// before publishing.
import { execFileSync } from "node:child_process"
import { readdirSync, rmSync } from "node:fs"

// npm is a .cmd shim on Windows, which cannot be spawned directly. When the
// script runs under npm (npm run check:tarball), npm_execpath points at the
// CLI entry point and is the portable way to reach it.
const npmExecPath = process.env.npm_execpath
const run = (args) =>
  npmExecPath
    ? execFileSync(process.execPath, [npmExecPath, ...args], { encoding: "utf8", shell: false })
    : execFileSync("npm", args, { encoding: "utf8", shell: true })

const REQUIRED = [
  "package/dist/index.js",
  "package/dist/index.d.ts",
  "package/dist/cli/index.js",
  "package/README.md",
  "package/README-zh.md",
  "package/LICENSE",
]

// pack into a scratch directory so the repository stays clean
const before = new Set(readdirSync("."))
run(["pack", "--pack-destination", "."])
const tarball = readdirSync(".").find((f) => f.endsWith(".tgz") && !before.has(f))
if (!tarball) {
  console.error("FAIL: npm pack produced no tarball")
  process.exit(1)
}

const listing = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" })
const entries = new Set(listing.split(/\r?\n/).filter(Boolean))

let failed = 0
for (const required of REQUIRED) {
  if (entries.has(required)) {
    console.log(`  OK  ${required}`)
  } else {
    console.log(`FAIL  ${required} is missing from the tarball`)
    failed++
  }
}

rmSync(tarball, { force: true })

if (failed > 0) {
  console.error(`\n${failed} required file(s) missing - the package would not work`)
  process.exit(1)
}
console.log(`\nOK  the tarball carries ${entries.size} entries`)
