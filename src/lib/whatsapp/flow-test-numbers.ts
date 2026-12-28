import { normalizePhone } from "@/lib/phone"

export function parseFlowTestNumbers(raw: string): { numbers: string[] } | { error: string } {
  const entries = raw.split(/[\n,;]+/).map((entry) => entry.trim()).filter(Boolean)
  if (entries.length > 20) return { error: "Add at most 20 test numbers." }
  const numbers: string[] = []
  for (const entry of entries) {
    if (!/^[+\d\s()-]+$/.test(entry)) return { error: `Invalid phone number: ${entry}` }
    const number = normalizePhone(entry)
    if (!number) return { error: `Invalid phone number: ${entry}` }
    if (!numbers.includes(number)) numbers.push(number)
  }
  return { numbers }
}
