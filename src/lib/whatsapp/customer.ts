import { customerName } from "./customer-name"
import type { SupabaseClient } from "@supabase/supabase-js"
import type { Database, Tables } from "@/lib/supabase/database.types"
import { cleanAnswers, type QualificationAnswers } from "@/lib/ai/qualification"
import type { Conversation } from "./types"
import type { WaStore } from "./store"
import { findOrCreateLead } from "@/lib/ai/tools"

type Lead = Pick<Tables<"leads">, "id" | "customer_name" | "location" | "email" | "quote_details" | "notes" | "closing">
type Db = SupabaseClient<Database>

export function customerFacts(lead: Lead) {
  const q = lead.quote_details
  const quote = q && typeof q === "object" && !Array.isArray(q) ? q : {}
  const answers = cleanAnswers({
    contact_name: lead.customer_name, contact_email: lead.email, location: quote.address || lead.location,
    property_type: quote.site_type_other || quote.site_type,
    monthly_consumption_kwh: quote.monthly_cost_unit === "kWh" ? quote.monthly_cost : null,
    monthly_pln_bill_idr: quote.monthly_cost_unit === "Rp" ? quote.monthly_cost : null,
    expected_savings: typeof quote.reduction_percent === "number" ? quote.reduction_percent + "%" : null,
    electrical_connection: ["1", "3"].includes(String(quote.meter_phase)) ? quote.meter_phase + " phase" : null,
  })
  // Only product/service excerpts. Staff notes, quote details and offers are not purchase confirmations.
  const records = lead.notes?.split("\n").filter(line =>
    /produk|pembelian|beli|pemasangan|terpasang|instal|servis|service|purchase|sold|warranty|garansi|panel|inverter|battery|baterai|maintenance|repair|perbaikan|remplacement|acheté/i.test(line)
  ).slice(-8).map(line => line.replace(/\S+@\S+|\+?\d[\d -]{8,}/g, "[private]").slice(0, 240))
  return { answers, records, requestedSystem: quote.installation_type, closing: lead.closing }
}

export async function lookupCustomer(db: Db, store: WaStore, c: Conversation) {
  const { data, error } = await db.from("leads")
    .select("id,customer_name,location,email,quote_details,notes,closing")
    .eq("phone_wa", c.wa_id).limit(2)
  if (error) throw new Error("Could not verify WhatsApp customer")
  if (data.length > 1 || (c.lead_id && data[0]?.id !== c.lead_id)) return { kind: "ambiguous" as const }
  if (!data.length) return { kind: "new" as const }
  const lead = data[0]
  if (!c.lead_id) {
    const link = await findOrCreateLead({ store, conversation: c, now: new Date(), handoffRequested: false }, {})
    if (!("lead_id" in link) || link.lead_id !== lead.id) return { kind: "ambiguous" as const }
  }
  const { data: visits } = await db.from("lead_schedules").select("kind,completed_at,location")
    .eq("lead_id", lead.id).not("completed_at", "is", null).is("cancelled_at", null)
    .order("completed_at", { ascending: false }).limit(5)
  const { answers, ...history } = customerFacts(lead)
  const visit = visits?.find(v => v.kind === "site_survey" && v.location)
  if (!answers.location && visit?.location) answers.location = visit.location
  return { kind: "existing" as const, answers, history: { ...history, completedVisits: visits?.map(v => v.kind) } }
}

export type Customer = Awaited<ReturnType<typeof lookupCustomer>>

export async function syncContact(db: Db, store: WaStore, id: string) {
  const c = await store.getConversation(id)
  if (!c?.lead_id) return
  const saved = await store.getQualification(id)
  if (saved?.lead_id !== c.lead_id) return
  const a: QualificationAnswers = cleanAnswers(saved.answers)
  const fields = { customer_name: customerName(a.contact_name), email: a.contact_email, location: a.location }
  for (const key of ["customer_name", "email", "location"] as const) {
    const value = fields[key]
    if (!value || (key === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))) continue
    const patch: Partial<typeof fields> = { [key]: value }
    const { error } = await db.from("leads").update(patch).eq("id", c.lead_id)
      .eq("phone_wa", c.wa_id).or(key + '.is.null,' + key + '.eq.""')
    if (error) console.error("Could not save WhatsApp contact field", key)
  }
}
