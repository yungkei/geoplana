// HTML report tests: self-contained (no scripts, no external
// resources), every piece of user content escaped, and the actionable
// UX contract - attention items with full ids + CLI commands, complete
// untruncated query text in the detail tables, and rate chips.
import { describe, expect, it } from "vitest"
import { renderTimelineHtml } from "../src/cli/timeline-html.js"
import type { DecisionTimelineResult } from "../src/storage/storage.js"
import type { Memory } from "../src/types.js"

const NOW = Date.now()
const DAY = 86_400_000

function memory(id: string, createdAt: number, content: string): Memory {
  return {
    id,
    namespace: "global",
    type: "decision",
    content,
    summary: null,
    tags: [],
    metadata: {},
    importance: 0.5,
    pinned: false,
    supersededBy: null,
    sourceEpisodeId: null,
    contentHash: `hash-${id}`,
    accessCount: 0,
    createdAt,
    updatedAt: createdAt,
    lastAccessedAt: null,
  }
}

const LONG_QUERY =
  "which vector database should the local benchmark use when the store is locked by another process?"

function fixture(): DecisionTimelineResult {
  return {
    decisions: [
      {
        memory: memory(
          "d1",
          NOW - 10 * DAY,
          'use <qdrant> & "local" mode <script>alert(1)</script>',
        ),
        recalls: [
          { at: NOW - 9 * DAY, query: LONG_QUERY, rank: 1, branch: "fts", outcome: "useful" },
          {
            at: NOW - 8 * DAY,
            query: "switch to pgvector?",
            rank: 5,
            branch: "fts",
            outcome: "useless",
          },
          { at: NOW - 7 * DAY, query: "vector db?", rank: 4, branch: "like", outcome: "unlabeled" },
        ],
      },
      { memory: memory("d2", NOW - 5 * DAY, "keep optimizer off"), recalls: [] },
    ],
    compressedSkipped: 2,
  }
}

describe("timeline HTML report", () => {
  it("escapes every piece of user content and ships no scripts or external resources", () => {
    const html = renderTimelineHtml(fixture(), {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      view: "dev",
    })
    expect(html).not.toContain("<script")
    expect(html).toContain("&lt;script&gt;")
    expect(html).toContain("&lt;qdrant&gt; &amp; &quot;local&quot;")
    expect(html).not.toMatch(/src=|href=|@import|url\(/)
  })

  it("needs-attention items carry full ids and the exact CLI command", () => {
    const html = renderTimelineHtml(fixture(), {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      view: "dev",
    })
    expect(html).toContain("needs attention (2)")
    expect(html).toContain("never recalled")
    expect(html).toContain("recalled but useless")
    expect(html).toContain("geoplana get d2")
    expect(html).toContain("geoplana get d1")
  })

  it("summary chips include the useful rate and label coverage", () => {
    const html = renderTimelineHtml(fixture(), {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      view: "dev",
    })
    expect(html).toContain("3 recalls")
    expect(html).toContain("1 useful (33%)")
    expect(html).toContain("label coverage 67%")
    expect(html).toContain("2 compressed logs skipped")
  })

  it("detail tables show complete untruncated query text and outcome badges", () => {
    const html = renderTimelineHtml(fixture(), {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      view: "dev",
    })
    expect(html).toContain("<details>")
    expect(html).toContain(LONG_QUERY) // full text, not clipped to a tooltip
    expect(html).toContain('class="badge good">useful</span>')
    expect(html).toContain('class="badge bad">useless</span>')
    expect(html).toContain('class="badge muted">unlabeled</span>')
  })

  it("all-good window gets a positive attention note", () => {
    const good: DecisionTimelineResult = {
      decisions: [
        {
          memory: memory("d9", NOW - DAY, "healthy"),
          recalls: [{ at: NOW, query: "q", rank: 1, branch: "fts", outcome: "useful" }],
        },
      ],
      compressedSkipped: 0,
    }
    expect(renderTimelineHtml(good, { days: 30, queryLog: true, view: "dev" })).toContain(
      "no action items",
    )
  })

  it("empty store and queryLog-off note", () => {
    const empty: DecisionTimelineResult = { decisions: [], compressedSkipped: 0 }
    expect(renderTimelineHtml(empty, { days: 30, queryLog: true, view: "dev" })).toContain(
      "no decision memories in the last 30 days",
    )
    expect(renderTimelineHtml(fixture(), { days: 30, queryLog: false, view: "dev" })).toContain(
      "metrics.queryLog is off",
    )
  })
})

describe("timeline HTML user view (default)", () => {
  it("leads with the recalled share and useful rate - no troubleshooting section", () => {
    const html = renderTimelineHtml(fixture(), { days: 30, queryLog: true, generatedAt: NOW })
    expect(html).toContain("your memory at work")
    expect(html).toContain("2 decisions saved")
    expect(html).toContain("1 recalled (50%)")
    expect(html).toContain("1 rated useful (33%)")
    expect(html).toContain("label coverage 67%")
    expect(html).not.toContain("needs attention")
  })

  it("ranks the most helpful decisions and draws daily activity bars", () => {
    const html = renderTimelineHtml(fixture(), {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      view: "user",
    })
    expect(html).toContain("most helpful decisions")
    expect(html).toContain("1 useful / 3 recalls")
    expect(html).toContain("recall activity by day")
    expect(html).toContain("<rect")
    // escaping holds in this view too
    expect(html).not.toContain("<script")
    expect(html).toContain("&lt;qdrant&gt;")
  })

  it("empty window explains itself instead of rendering blank sections", () => {
    const empty: DecisionTimelineResult = { decisions: [], compressedSkipped: 0 }
    const html = renderTimelineHtml(empty, { days: 30, queryLog: true, view: "user" })
    expect(html).toContain("no recall events in this window")
    expect(html).toContain("no recalls yet in this window")
  })

  it("details every useful recall: when, which query, which decision - newest first", () => {
    const result: DecisionTimelineResult = {
      decisions: [
        {
          memory: memory("d1", NOW - 10 * DAY, "use qdrant local mode"),
          recalls: [
            { at: NOW - 9 * DAY, query: LONG_QUERY, rank: 1, branch: "fts", outcome: "useful" },
            {
              at: NOW - 2 * DAY,
              query: "recent qdrant question",
              rank: 2,
              branch: "like",
              outcome: "useful",
            },
            { at: NOW - 1 * DAY, query: "not rated", rank: 3, branch: "fts", outcome: "unlabeled" },
          ],
        },
      ],
      compressedSkipped: 0,
    }
    const html = renderTimelineHtml(result, {
      days: 30,
      queryLog: true,
      generatedAt: NOW,
      view: "user",
    })
    expect(html).toContain("useful recalls - which query helped, and when")
    expect(html).toContain("decision that helped")
    expect(html).toContain(LONG_QUERY) // complete query text
    expect(html).not.toContain("not rated</td>") // only useful events listed
    // newest useful recall appears before the older one
    expect(html.indexOf("recent qdrant question")).toBeLessThan(html.indexOf(LONG_QUERY))
  })

  it("no useful events yet: the section teaches how to get them", () => {
    const empty: DecisionTimelineResult = { decisions: [], compressedSkipped: 0 }
    expect(renderTimelineHtml(empty, { days: 30, queryLog: true, view: "user" })).toContain(
      "no useful-rated recalls yet",
    )
  })
})
