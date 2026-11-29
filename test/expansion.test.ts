// Query expansion unit tests: deterministic, local, model-free.
import { describe, expect, it } from "vitest"
import { expandQuery } from "../src/core/expansion.js"

describe("expandQuery", () => {
  it("adds cross-language equivalents for a technical concept", () => {
    const r = expandQuery("database connection pool limit")
    expect(r.added).toContain("数据库")
    expect(r.added).toContain("连接池")
    expect(r.added).toContain("上限")
    expect(r.text.startsWith("database connection pool limit ")).toBe(true)
  })

  it("bridges morphological variants and irregular forms", () => {
    const r = expandQuery("the compile step is broken since the upgrade")
    expect(r.added).toContain("build")
    expect(r.added).toContain("broke")
    expect(r.added).toContain("upgrading")
  })

  it("expands multi-word concept forms found in the query text", () => {
    const r = expandQuery("where should I look when reviewing a pull request")
    expect(r.added).toContain("代码评审")
  })

  it("adds intent-scoped vocabulary for a classified intent", () => {
    const r = expandQuery("why did the deployment fail again")
    expect(r.added).toContain("failure")
    expect(r.added).toContain("报错")
  })

  it("leaves queries without known concepts untouched", () => {
    const r = expandQuery("quantum zebra blockchain harvest")
    expect(r.added).toEqual([])
    expect(r.text).toBe("quantum zebra blockchain harvest")
  })

  it("is deterministic", () => {
    const a = expandQuery("cache layer migration")
    const b = expandQuery("cache layer migration")
    expect(a.added).toEqual(b.added)
    expect(a.text).toBe(b.text)
  })
})
