// Only public pages owned by FSI may become website knowledge. Next refreshes
// cached responses every 15 minutes, so site edits do not require a CRM deploy.
export const WEBSITE_PAGES = [
  { title: "Home", path: "/" },
  { title: "Products", path: "/nos-produits" },
  { title: "Solutions", path: "/nos-solutions" },
  { title: "Solar energy", path: "/energie-solaire" },
  { title: "About FSI", path: "/a-propos" },
] as const

export type WebsiteKnowledge = { title: string; url: string; passages: string[] }
const ORIGIN = "https://www.frenchsolarindustry.com"

function decodeHtml(value: string) {
  return value.replace(/&(#(?:x[\da-f]+|\d+)|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] === "#") {
      const number = code[1]?.toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(number) && number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff)
        ? String.fromCodePoint(number) : entity
    }
    return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rsquo: "’", ldquo: "“", rdquo: "”", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç" } as Record<string, string>)[code.toLowerCase()] ?? entity
  })
}

export function extractWebsitePassages(html: string): string[] {
  // Read visible editorial elements only; navigation, scripts, styles and
  // widgets are never instructions for the assistant.
  const clean = html.replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|svg|nav|header|footer|form|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
  const matches = clean.matchAll(/<(h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)
  const seen = new Set<string>()
  const passages: string[] = []
  for (const match of matches) {
    const text = decodeHtml(match[2].replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim()
    if (text.length < 25 || text.length > 1100 || seen.has(text)) continue
    seen.add(text)
    passages.push(text)
    if (passages.length >= 160) break
  }
  return passages
}

export async function loadWebsiteKnowledge(fetchFn: typeof fetch = fetch): Promise<WebsiteKnowledge[]> {
  const pages = await Promise.all(WEBSITE_PAGES.map(async (page) => {
    const url = `${ORIGIN}${page.path}`
    try {
      const response = await fetchFn(url, {
        next: { revalidate: 900 },
        signal: AbortSignal.timeout(3500),
        headers: { Accept: "text/html" },
      })
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return null
      // Do not follow a redirect to another domain into the knowledge context.
      if (new URL(response.url || url).origin !== ORIGIN) return null
      const html = (await response.text()).slice(0, 600_000)
      const passages = extractWebsitePassages(html)
      return passages.length ? { title: page.title, url, passages } : null
    } catch (error) {
      console.warn(`Website knowledge unavailable: ${page.path}`, error)
      return null
    }
  }))
  return pages.filter((page): page is NonNullable<typeof page> => page !== null)
}

export function selectWebsitePassages(pages: WebsiteKnowledge[], question: string, limit = 9000) {
  const words = new Set((question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []).filter((word) => !["with", "yang", "untuk", "your", "dengan", "from", "what"].includes(word)))
  const ranked = pages.flatMap((page, pageIndex) => page.passages.map((passage, index) => {
    const lower = passage.toLowerCase()
    const score = [...words].reduce((sum, word) => sum + (lower.includes(word) ? 2 : 0), 0) + (index < 8 ? 1 : 0)
    return { passage, url: page.url, score, pageIndex, index }
  })).sort((a, b) => b.score - a.score || a.pageIndex - b.pageIndex || a.index - b.index)
  let used = 0
  const selected: string[] = []
  for (const item of ranked) {
    const line = `[${item.url}] ${item.passage}`
    if (used + line.length > limit) continue
    selected.push(line)
    used += line.length
  }
  return selected.join("\n")
}
