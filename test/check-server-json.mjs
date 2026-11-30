// Verify that the MCP registry manifest agrees with the package manifest.
//
// The official registry stores metadata only: the code stays on npm. To
// accept an npm package it reads the *published* package.json and checks
// that its mcpName field equals the server name from server.json. A
// mismatch is rejected at publish time, after the version is already
// public and immutable.
//
// This is the static half of that check: it runs offline, so CI catches a
// mismatch before a version is ever published. The packed artifact is
// verified separately by check-tarball.mjs, which proves mcpName really
// lands inside the tarball.
//
// Pass --online to additionally ask the registry's own validator and npm
// whether the version is published with the expected mcpName.
import { readFileSync } from "node:fs"

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
const server = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8"))

const SCHEMA_URL = "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
const REGISTRY_VALIDATE = "https://registry.modelcontextprotocol.io/v0.1/validate"

let failed = 0
let warned = 0

const ok = (label, detail = "") => console.log(`  OK    ${label}${detail ? `  ->  ${detail}` : ""}`)
const warn = (label, detail = "") => {
  warned++
  console.log(`  WARN  ${label}${detail ? `  ->  ${detail}` : ""}`)
}
const fail = (label, detail = "") => {
  failed++
  console.log(`  FAIL  ${label}${detail ? `  ->  ${detail}` : ""}`)
}
const check = (label, condition, detail = "") => {
  if (condition) ok(label, detail)
  else fail(label, detail)
  return condition
}

console.log("=== MCP registry manifest ===\n")

console.log("--- package identity ---")
check("package.json declares mcpName", typeof pkg.mcpName === "string", pkg.mcpName ?? "(absent)")
check("server.json name matches package mcpName", server.name === pkg.mcpName, server.name)
check(
  "server name is a reverse-DNS name with one slash",
  /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/.test(server.name ?? ""),
  server.name,
)

const owner = /github\.com[/:]([^/]+)\//.exec(pkg.repository?.url ?? "")?.[1]
const nameOwner = /^io\.github\.([^/]+)\//.exec(server.name ?? "")?.[1]
check("server name uses the io.github.<owner> namespace", Boolean(nameOwner), nameOwner ?? "(not io.github)")
check(
  "server name owner matches the repository owner",
  Boolean(owner) && owner === nameOwner,
  `repository ${owner ?? "(none)"} vs server ${nameOwner ?? "(none)"}`,
)

console.log("\n--- version pinning ---")
check("server.json version matches package.json", server.version === pkg.version, server.version)
const npmPackage = (server.packages ?? []).find((p) => p.registryType === "npm")
check("server.json declares an npm package", Boolean(npmPackage))
check("npm package identifier matches package.json name", npmPackage?.identifier === pkg.name, npmPackage?.identifier)
check("npm package version matches package.json", npmPackage?.version === pkg.version, npmPackage?.version)
check("transport is stdio", npmPackage?.transport?.type === "stdio", npmPackage?.transport?.type)

console.log("\n--- manifest shape ---")
check("description is present", typeof server.description === "string" && server.description.length > 0)
check(
  "description is at most 100 characters",
  (server.description ?? "").length <= 100,
  `${(server.description ?? "").length} characters`,
)
check("$schema points at the official schema", server.$schema === SCHEMA_URL, server.$schema)
check("server.json ships in the package", (pkg.files ?? []).includes("server.json"), (pkg.files ?? []).join(", "))

if (process.argv.includes("--online")) {
  console.log("\n--- live registry and npm ---")

  try {
    const res = await fetch(REGISTRY_VALIDATE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(server),
    })
    const body = await res.json()
    check(
      "the registry validator accepts the manifest",
      res.ok && body.valid === true,
      body.valid === true ? "valid" : JSON.stringify(body.issues ?? body).slice(0, 200),
    )
  } catch (e) {
    warn("the registry validator could not be reached", e.message)
  }

  try {
    const encoded = pkg.name.replace("/", "%2F")
    const meta = await fetch(`https://registry.npmjs.org/${encoded}`).then((r) => r.json())
    const published = meta.versions?.[pkg.version]
    if (!published) {
      warn(
        `version ${pkg.version} is not published yet`,
        "publish it before running mcp-publisher publish",
      )
    } else {
      check(
        "the published version carries mcpName",
        published.mcpName === server.name,
        published.mcpName ?? "(absent)",
      )
    }
  } catch (e) {
    warn("the npm registry could not be reached", e.message)
  }
}

console.log("")
if (failed > 0) {
  console.error(`FAILED: ${failed} check(s) failed${warned ? `, ${warned} warning(s)` : ""}`)
  process.exit(1)
}
console.log(`OK: the manifest matches the package${warned ? ` (${warned} warning(s))` : ""}`)
