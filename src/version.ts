import { createRequire } from "node:module"

const require = createRequire(import.meta.url)

function resolveVersion(): string {
  for (const path of ["../package.json", "../../package.json"]) {
    try {
      const pkg = require(path) as { version?: string }
      if (pkg.version) return pkg.version
    } catch {
      // try next location
    }
  }
  return "0.0.0-dev"
}

/** geoplana's own version, recorded in schema_migrations and backup headers. */
export const APP_VERSION: string = resolveVersion()
