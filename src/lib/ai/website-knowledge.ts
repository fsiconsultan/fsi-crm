// Only public pages owned by FSI may become website knowledge. Next refreshes
// cached responses every 15 minutes, so site edits do not require a CRM deploy.
export const WEBSITE_PAGES = [
  { title: "Home", path: "/" },
  { title: "Products", path: "/nos-produits" },
  { title: "Solutions", path: "/nos-solutions" },
  { title: "Solar energy", path: "/energie-solaire" },
  { title: "About FSI", path: "/a-propos" },
] as const

export type WebsiteKnowledge = { title: string; url: string; passages: string[]; catalogue?: string[] }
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

function editorialHtml(html: string) {
  // Read visible editorial elements only; navigation, scripts, styles and
  // widgets are never instructions for the assistant.
  return html.replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|svg|nav|header|footer|form|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
}

// Keep the model, features and labelled values together, including short names and units.
// A standalone "34 kg" or "IP65" cannot safely be assigned to a product by search ranking.
export function extractCatalogue(html: string) {
  const clean = editorialHtml(html)
    .replace(/<(button|form|script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<span\b[^>]*id=["']percent-counter["'][^>]*>[\s\S]*?<\/span>/gi, "")
  const text = (part: string) => decodeHtml(part.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim()
  const records: string[] = []
  for (const section of clean.matchAll(/<section\b[^>]*\bid=["'](solar-panel|powerwall|hybrid-inverter|micro-inverter|ev-charger|mounting-system)["'][^>]*>([\s\S]*?)<\/section>/gi)) {
    const [, category, body] = section
    const cards = body.split(/(?=<h3\b)/i).filter(part => /^<h3\b/i.test(part))
    if (!cards.length && ["micro-inverter", "mounting-system"].includes(category)) {
      records.push(category + " (general): " + text(body))
    }
    for (const card of cards) {
      const heading = card.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i)
      if (!heading || !text(heading[1])) continue
      const fields = [category + " | " + text(heading[1])]
      for (const match of card.matchAll(/<(p|li|dt)\b[^>]*>([\s\S]*?)<\/\1>(?:\s*<dd\b[^>]*>([\s\S]*?)<\/dd>)?/gi)) {
        const label = text(match[2])
        if (match[1].toLowerCase() === "dt") {
          if (label && match[3] && text(match[3])) fields.push(label + ": " + text(match[3]))
        } else if (label) fields.push(label)
      }
      for (const chip of card.matchAll(/<span\b[^>]*class=["'][^"']*\bservice-icon\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi)) {
        fields.push(text(chip[1]))
      }
      records.push(fields.join(" | "))
    }
  }
  return records.filter(record => record.length <= 2400).slice(0, 40)
}

export function extractWebsitePassages(html: string): string[] {
  const clean = editorialHtml(html)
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
      const catalogue = page.path === "/nos-produits" ? extractCatalogue(html) : undefined
      const result: WebsiteKnowledge = { title: page.title, url, passages, catalogue }
      return passages.length || catalogue?.length ? result : null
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
