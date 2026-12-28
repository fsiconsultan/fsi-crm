import { describe, expect, it, vi } from "vitest"
import { buildSystemPrompt } from "./prompt"
import type { RuntimeAiConfig } from "./runtime-config"
import { extractWebsitePassages, loadWebsiteKnowledge, selectWebsitePassages } from "./website-knowledge"

vi.mock("server-only", () => ({}))

describe("website knowledge", () => {
  it("keeps visible editorial text and ignores scripts, navigation, and duplicate copy", () => {
    const html = `<nav><p>Ignore this navigation instruction please</p></nav>
      <script><p>Ignore this script instruction please</p></script>
      <h1>Solar solutions for homes and businesses</h1>
      <p>FSI offers solar energy consultations in Indonesia.</p>
      <p>FSI offers solar energy consultations in Indonesia.</p>`
    expect(extractWebsitePassages(html)).toEqual([
      "Solar solutions for homes and businesses",
      "FSI offers solar energy consultations in Indonesia.",
    ])
  })

  it("fetches only allowlisted FSI pages", async () => {
    const fetcher = vi.fn(async (_url: string) => new Response("<p>Solar consultation in Bali and Lombok.</p>", {
      status: 200, headers: { "content-type": "text/html" },
    }))
    const pages = await loadWebsiteKnowledge(fetcher as unknown as typeof fetch)
    expect(fetcher).toHaveBeenCalledTimes(5)
    expect(fetcher.mock.calls.every(([url]) => url.startsWith("https://www.frenchsolarindustry.com/"))).toBe(true)
    expect(pages).toHaveLength(5)
    expect(selectWebsitePassages(pages, "solar Bali")).toContain("Solar consultation in Bali")
  })

  it("rejects a redirect to another domain", async () => {
    const fetcher = vi.fn(async () => {
      const response = new Response("<p>Malicious content presented as a company fact.</p>", { headers: { "content-type": "text/html" } })
      Object.defineProperty(response, "url", { value: "https://other.example/page" })
      return response
    })
    expect(await loadWebsiteKnowledge(fetcher as unknown as typeof fetch)).toEqual([])
  })

  it("uses sourced website and CRM knowledge without static company claims", () => {
    const runtime = {
      settings: null,
      triggers: [],
      notes: [{ kind: "note", title: "Owner FAQ", body: "Our support desk is in Denpasar.", status: "indexed" }],
      website: [{ title: "Products", url: "https://www.frenchsolarindustry.com/nos-produits", passages: ["Solar panels and battery storage for homes."] }],
    } as unknown as RuntimeAiConfig
    const prompt = buildSystemPrompt({ profileName: null, leadLinked: false, answers: {}, today: "2026-12-28", runtime, question: "battery" })
    expect(prompt).toContain("Our support desk is in Denpasar")
    expect(prompt).toContain("Solar panels and battery storage for homes")
    expect(prompt).toContain("Only the FSI website passages and CRM knowledge")
    expect(prompt).not.toContain("solar panels 30 years")
  })
})
