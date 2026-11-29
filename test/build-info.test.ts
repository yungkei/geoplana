import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { buildFingerprint, computeBuildFingerprint } from "../src/build-info.js"
import { APP_VERSION } from "../src/version.js"

describe("build fingerprint", () => {
  it("starts with the app version", () => {
    expect(buildFingerprint().startsWith(`${APP_VERSION}-`)).toBe(true)
  })

  it("is stable for identical content", () => {
    const root = mkdtempSync(join(tmpdir(), "geoplana-build-"))
    mkdirSync(join(root, "dist"))
    writeFileSync(join(root, "dist", "a.js"), "one")
    expect(computeBuildFingerprint(root)).toBe(computeBuildFingerprint(root))
  })

  it("changes when the shipped files change", () => {
    const root = mkdtempSync(join(tmpdir(), "geoplana-build-"))
    mkdirSync(join(root, "dist"))
    writeFileSync(join(root, "dist", "a.js"), "one")
    const first = computeBuildFingerprint(root)
    writeFileSync(join(root, "dist", "a.js"), "two")
    expect(computeBuildFingerprint(root)).not.toBe(first)
  })

  it("falls back to the version alone when no dist directory exists", () => {
    const root = mkdtempSync(join(tmpdir(), "geoplana-build-"))
    expect(computeBuildFingerprint(root)).toMatch(new RegExp(`^${APP_VERSION}-[0-9a-f]{12}$`))
  })
})
