import { describe, expect, it } from "vitest"
import {
  normalizeProjectDir,
  projectNamespace,
  projectSlug,
  recallNamespaces,
  scopeForType,
} from "../src/core/scope.js"
import { cleanStatement, isDurableStatement, statementIssue } from "../src/core/statement.js"

describe("project directory normalization", () => {
  it("uses forward slashes regardless of the reported separator", () => {
    expect(normalizeProjectDir("D:\\workspace\\repo")).toBe("D:/workspace/repo")
    expect(normalizeProjectDir("D:/workspace/repo")).toBe("D:/workspace/repo")
  })

  it("strips trailing separators", () => {
    expect(normalizeProjectDir("D:/workspace/repo/")).toBe("D:/workspace/repo")
    expect(normalizeProjectDir("/repo/")).toBe("/repo")
  })

  it("keeps the root path intact", () => {
    expect(normalizeProjectDir("/")).toBe("/")
  })

  it("preserves case, which is significant on Linux", () => {
    expect(normalizeProjectDir("/Repo/Sub")).toBe("/Repo/Sub")
  })

  it("resolves the same project to one namespace", () => {
    expect(projectNamespace("D:\\workspace\\repo")).toBe(projectNamespace("D:/workspace/repo/"))
  })

  it("extracts the project folder name", () => {
    expect(projectSlug("D:\\workspace\\team\\repo")).toBe("repo")
    expect(projectSlug("/")).toBeNull()
  })
})

describe("scope routing", () => {
  it("routes durable types to a shared scope", () => {
    expect(scopeForType("decision")).toBe("project")
    expect(scopeForType("preference")).toBe("project")
    expect(scopeForType("instruction")).toBe("global")
  })

  it("keeps conversation artifacts in the session scope", () => {
    expect(scopeForType("fact")).toBe("session")
    expect(scopeForType("error")).toBe("session")
    expect(scopeForType("context")).toBe("session")
  })
})

describe("recall namespaces", () => {
  it("reads global, project and the current session", () => {
    expect(recallNamespaces("D:\\repo", "s1")).toEqual(["global", "project:D:/repo", "session:s1"])
  })

  it("omits what is unknown", () => {
    expect(recallNamespaces(undefined, "s1")).toEqual(["global", "session:s1"])
    expect(recallNamespaces("/repo", undefined)).toEqual(["global", "project:/repo"])
  })
})

describe("statement quality gate", () => {
  it("accepts complete statements", () => {
    expect(isDurableStatement("我们决定使用 Valkey 而不是 Memcached，因为本地部署更简单")).toBe(
      true,
    )
    expect(isDurableStatement("always run the full test gate before pushing")).toBe(true)
    expect(isDurableStatement("请始终使用单引号，不要用双引号")).toBe(true)
  })

  it("rejects fragments that end mid-clause", () => {
    expect(statementIssue("换成 `execSync`（走 shell）：")).toBe("dangling")
    expect(statementIssue("改为复制 |")).toBe("too-short")
    expect(statementIssue("决定能否真删除 —— npm 仅允许 72 小时内 unpublish）+ 登录状态：")).toBe(
      "dangling",
    )
  })

  it("rejects a match that ran past its clause", () => {
    expect(statementIssue("不再用 `rm -rf`** —— 这次教训已记录）+ 单 commit")).toBe(
      "clause-overrun",
    )
  })

  it("rejects a statement that was cut off mid-thought", () => {
    expect(
      statementIssue(
        "Do not wait, sleep, poll, or report the backgrounded work as complete until a later completion notification is added to ",
      ),
    ).toBe("truncated")
  })

  it("rejects multi-line code excerpts", () => {
    expect(statementIssue("ErrorAction SilentlyContinue\nRemove-Item foo")).toBe("multiline")
  })

  it("rejects statements that end with a symbol", () => {
    expect(statementIssue("error，不自动重启 ❌")).toBe("dangling")
  })

  it("rejects too-short and non-prose fragments", () => {
    expect(statementIssue("改为复制 |")).toBe("too-short")
    expect(statementIssue("=== === ===")).toBe("too-short")
  })

  it("strips markdown emphasis and code markers", () => {
    expect(cleanStatement("**always use strict mode**")).toBe("always use strict mode")
    expect(cleanStatement("use `npm ci` for installs")).toBe("use npm ci for installs")
  })
})
