// The opencode shim's per-turn recall gate.
//
// Recall used to be opt-in (GEOPLANA_RECALL=1), which meant a fresh install
// never injected per-turn memories and never produced the hook:recall
// evidence the self-tuning gate needs. It is on by default now; 0 opts out.
import { describe, expect, it } from "vitest"
import { perTurnRecallEnabled } from "../adapters/opencode/index.js"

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
