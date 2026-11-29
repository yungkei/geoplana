// verify: all CLI command/arg descriptions and error messages are English-only
import { readFileSync } from "node:fs"

const files = ["src/cli/index.ts", "src/hooks/install.ts", "src/mcp/server.ts"]
let failed = false

for (const file of files) {
  const src = readFileSync(file, "utf8")
  const descs = [...src.matchAll(/description:\s*"([^"]*)"/g)].map((m) => m[1])
  const nonAscii = descs.filter((d) => /[^\x00-\x7F]/.test(d))
  console.log(`${file}: ${descs.length} descriptions, ${nonAscii.length} non-ASCII`)
  for (const d of nonAscii) {
    console.log(`  NON-ENGLISH: ${d}`)
    failed = true
  }
}
console.log(failed ? "I18N CHECK FAILED" : "I18N CHECK OK")
process.exit(failed ? 1 : 0)
