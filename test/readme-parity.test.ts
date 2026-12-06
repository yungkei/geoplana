// README hygiene guards.
//
// The English and Chinese READMEs must stay in step: same sections, same
// order, same depth. A section that exists in one language only is how
// documentation drifts, so the parity is enforced here instead of by
// hand.
//
// The second guard is about what must never reach the repository: local
// paths, a user name, or a temp file. The bench harness and its results
// stay under docs/ (gitignored); a path or a user name in a shipped README
// is a leak of the machine that produced it.
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const ENGLISH = readFileSync(join(ROOT, "README.md"), "utf8")
const CHINESE = readFileSync(join(ROOT, "README-zh.md"), "utf8")

interface Heading {
  level: number
  title: string
}

function headings(markdown: string): Heading[] {
  const found: Heading[] = []
  for (const line of markdown.split("\n")) {
    const match = /^(#{2,4})\s+(.*)$/.exec(line)
    if (match) found.push({ level: match[1]!.length, title: match[2]!.trim() })
  }
  return found
}

describe("readme parity", () => {
  it("has the same section count in both languages", () => {
    expect(headings(CHINESE)).toHaveLength(headings(ENGLISH).length)
  })

  it("has the same section depth in the same order", () => {
    const english = headings(ENGLISH)
    const chinese = headings(CHINESE)
    expect(chinese.map((h) => h.level)).toEqual(english.map((h) => h.level))
  })

  it("keeps the section order stable in both languages", () => {
    const english = headings(ENGLISH)
    const chinese = headings(CHINESE)
    // the titles are translated, so the order is checked by position: the
    // n-th section of one file is the n-th section of the other
    expect(chinese).toHaveLength(english.length)
    for (let index = 0; index < english.length; index += 1) {
      expect(chinese[index]!.level).toBe(english[index]!.level)
    }
  })

  it("links to the other language from the header", () => {
    expect(ENGLISH).toContain("README-zh.md")
    expect(CHINESE).toContain("README.md")
  })
})

describe("readme hygiene", () => {
  const leaks: Array<[string, RegExp]> = [
    ["windows user path", /[A-Za-z]:\\Users\\/i],
    ["posix user path", /\/Users\/[A-Za-z0-9._-]+\//],
    ["windows workspace path", /[A-Za-z]:\\workspace\\/i],
    ["temp directory", /AppData[\\/]Local[\\/]Temp/i],
    ["local bench output", /docs[\\/]bench-results/i],
  ]

  for (const [name, pattern] of leaks) {
    it(`does not contain a ${name}`, () => {
      expect(ENGLISH).not.toMatch(pattern)
      expect(CHINESE).not.toMatch(pattern)
    })
  }
})
