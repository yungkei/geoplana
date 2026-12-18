// The opencode shim's per-turn recall gate and transcript serialization.
//
// Recall used to be opt-in (GEOPLANA_RECALL=1), which meant a fresh install
// never injected per-turn memories and never produced the hook:recall
// evidence the self-tuning gate needs. It is on by default now; 0 opts out.
//
// serializeTranscript must understand BOTH message shapes: v1 is
// `{ info: { role }, parts }`, v2 is flat `{ type, text, content }`. When it
// only knew v1, every v2 compaction archived "## unknown" lines (97% of
// snapshots on a real store) while the report still claimed them rescued.
import { describe, expect, it } from "vitest"
import { perTurnRecallEnabled, serializeTranscript } from "../adapters/opencode/index.js"

describe("opencode per-turn recall gate", () => {
  it("is on by default so a fresh install collects recall evidence", () => {
    expect(perTurnRecallEnabled({})).toBe(true)
    expect(perTurnRecallEnabled({ GEOPLANA_RECALL: "1" })).toBe(true)
    expect(perTurnRecallEnabled({ GEOPLANA_RECALL: "" })).toBe(true)
  })

  it("can be opted out with GEOPLANA_RECALL=0 (legacy name too)", () => {
    expect(perTurnRecallEnabled({ GEOPLANA_RECALL: "0" })).toBe(false)
    expect(perTurnRecallEnabled({ PLANARIA_RECALL: "0" })).toBe(false)
  })
})

describe("serializeTranscript shape compatibility", () => {
  it("serializes v1 messages ({ info, parts })", () => {
    const out = serializeTranscript([
      { info: { role: "user" }, parts: [{ type: "text", text: "v1 question" }] },
      {
        info: { role: "assistant" },
        parts: [
          { type: "text", text: "v1 answer" },
          { type: "tool", tool: "bash", state: { input: { command: "ls" } } },
        ],
      },
    ])
    expect(out).toContain("## user")
    expect(out).toContain("v1 question")
    expect(out).toContain("## assistant")
    expect(out).toContain("v1 answer")
    expect(out).toContain('[tool:bash] {"command":"ls"}')
    expect(out).not.toContain("unknown")
  })

  it("serializes v2 flat messages ({ type, text, content })", () => {
    const out = serializeTranscript([
      { type: "user", text: "v2 question" },
      {
        type: "assistant",
        content: [
          { type: "text", text: "v2 answer" },
          { type: "tool", name: "shell", state: { input: { command: "pwd" } } },
        ],
      },
    ])
    expect(out).toContain("## user")
    expect(out).toContain("v2 question")
    expect(out).toContain("## assistant")
    expect(out).toContain("v2 answer")
    expect(out).toContain('[tool:shell] {"command":"pwd"}')
    expect(out).not.toContain("unknown")
  })

  it("does not emit ## unknown for either shape", () => {
    const v1 = serializeTranscript([
      { info: { role: "user" }, parts: [{ type: "text", text: "hi" }] },
    ])
    const v2 = serializeTranscript([{ type: "user", text: "hi" }])
    expect(v1).not.toContain("## unknown")
    expect(v2).not.toContain("## unknown")
  })
})
