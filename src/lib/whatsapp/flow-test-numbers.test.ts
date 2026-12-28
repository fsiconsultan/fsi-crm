import { describe, expect, it } from "vitest"
import { parseFlowTestNumbers } from "./flow-test-numbers"

describe("parseFlowTestNumbers", () => {
  it("normalizes Indonesian numbers and removes duplicates", () => {
    expect(parseFlowTestNumbers("08117337379\n+62 811 7337 379"))
      .toEqual({ numbers: ["628117337379"] })
  })

  it("rejects invalid input instead of silently saving a partial list", () => {
    expect(parseFlowTestNumbers("08117337379\nnot a phone"))
      .toMatchObject({ error: expect.any(String) })
  })

  it("accepts an empty list to remove every test number", () => {
    expect(parseFlowTestNumbers(" ")).toEqual({ numbers: [] })
  })
})
