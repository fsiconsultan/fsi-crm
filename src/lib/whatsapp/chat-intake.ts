import { cleanAnswers, type QualificationAnswers } from "@/lib/ai/qualification"
import { findOrCreateLead } from "@/lib/ai/tools"
import type { PendingReply } from "./ingest"
import type { CloudApi } from "./cloud-api"
import { sendAndRecord, type OutboundContent } from "./outbound"
import { safeLog, type WaStore } from "./store"

type Step = "language" | "name" | "email" | "kind" | "need" | "location" | "property" | "bill" | "savings" | "connection" | "battery" | "timeline" | "done"
type Language = "id" | "en"
type Choice = { id: string; title: string }
type Prompt = { id: string; en: string; buttons?: { id: Choice[]; en: Choice[] } }

// The first contact is a short, predictable chat rather than a Meta Flow form.
// Internal progress lives beside qualification answers so it is tied to the
// conversation and survives webhook retries and server restarts.
const prompts: Record<Exclude<Step, "done">, Prompt> = {
  language: { id: "Halo! Silakan pilih bahasa. / Hi! Please choose your language.", en: "Halo! Silakan pilih bahasa. / Hi! Please choose your language.", buttons: {
    id: [{ id: "fsi_lang_id", title: "Indonesia" }, { id: "fsi_lang_en", title: "English" }],
    en: [{ id: "fsi_lang_id", title: "Indonesia" }, { id: "fsi_lang_en", title: "English" }],
  } },
  name: { id: "Siapa nama lengkap Anda?", en: "What is your full name?" },
  email: { id: "Apa alamat email Anda untuk tindak lanjut proposal?", en: "What is your email address for the proposal follow-up?" },
  kind: { id: "Apakah Anda pelanggan baru atau sudah pernah menjadi pelanggan FSI?", en: "Are you a new or existing FSI customer?", buttons: {
    id: [{ id: "fsi_kind_new", title: "Pelanggan baru" }, { id: "fsi_kind_existing", title: "Sudah pelanggan" }],
    en: [{ id: "fsi_kind_new", title: "New customer" }, { id: "fsi_kind_existing", title: "Existing customer" }],
  } },
  need: { id: "Apa kebutuhan Anda terkait tenaga surya? Ceritakan singkat proyek atau produk yang dicari.", en: "What do you need help with? Briefly describe your solar project or the product you are looking for." },
  location: { id: "Di kota atau area mana properti Anda berada?", en: "Which city or area is your property in?" },
  property: { id: "Jenis properti Anda apa (rumah, vila, hotel, atau bangunan komersial)?", en: "What type of property is it (house, villa, hotel, or commercial building)?" },
  bill: { id: "Berapa rata-rata tagihan PLN Anda per bulan? Jika lebih mudah, kirim pemakaian kWh bulanan.", en: "What is your average monthly PLN bill? You can share monthly kWh usage instead." },
  savings: { id: "Berapa target penghematan listrik Anda?", en: "What is your electricity savings target?", buttons: {
    id: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "Hingga 100%" }],
    en: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "Up to 100%" }],
  } },
  connection: { id: "Sambungan PLN Anda 1 fase atau 3 fase? Jika belum tahu, tulis 'belum tahu'; Anda bisa kirim foto meter untuk tim FSI.", en: "Is your PLN connection single-phase or three-phase? If unsure, type 'not sure'; you can send a meter photo for our team." },
  battery: { id: "Apakah Anda ingin baterai untuk cadangan saat PLN padam?", en: "Would you like battery backup during PLN outages?", buttons: {
    id: [{ id: "fsi_battery_yes", title: "Ya" }, { id: "fsi_battery_no", title: "Tidak" }, { id: "fsi_battery_unsure", title: "Belum tahu" }],
    en: [{ id: "fsi_battery_yes", title: "Yes" }, { id: "fsi_battery_no", title: "No" }, { id: "fsi_battery_unsure", title: "Not sure" }],
  } },
  timeline: { id: "Kapan Anda ingin mulai pemasangan?", en: "When would you like to install the system?" },
}

const next: Record<Exclude<Step, "done">, Step> = {
  language: "name", name: "email", email: "kind", kind: "need", need: "location",
  location: "property", property: "bill", bill: "savings", savings: "connection",
  connection: "battery", battery: "timeline", timeline: "done",
}

function currentStep(raw: unknown): Step | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const value = (raw as Record<string, unknown>)._intake_step
  return typeof value === "string" && (value === "done" || value in prompts) ? value as Step : null
}

function languageOf(answers: QualificationAnswers): Language {
  return answers.preferred_language === "English" ? "en" : "id"
}

function question(step: Exclude<Step, "done">, language: Language): OutboundContent {
  const prompt = prompts[step]
  const body = prompt[language]
  const buttons = prompt.buttons?.[language]
  return buttons ? { type: "buttons", body, buttons } : { type: "text", body }
}

function parseAnswer(step: Exclude<Step, "done">, body: string, choiceId: string | null | undefined): Partial<QualificationAnswers> | null {
  const value = body.trim()
  const lower = value.toLowerCase()
  if (step === "language") {
    if (choiceId === "fsi_lang_id" || /^(indonesia|bahasa indonesia|id)$/i.test(value)) return { preferred_language: "Indonesian" }
    if (choiceId === "fsi_lang_en" || /^(english|inggris|en)$/i.test(value)) return { preferred_language: "English" }
    return null
  }
  if (step === "name") return value.length >= 2 && value.length <= 100 ? { contact_name: value } : null
  if (step === "email") return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? { contact_email: lower } : null
  if (step === "kind") {
    if (choiceId === "fsi_kind_new" || /^(new|new customer|baru|pelanggan baru)$/i.test(value)) return { customer_kind: "new" }
    if (choiceId === "fsi_kind_existing" || /^(existing|existing customer|lama|pelanggan lama|sudah pelanggan)$/i.test(value)) return { customer_kind: "existing" }
    return null
  }
  if (step === "savings") {
    if (choiceId?.startsWith("fsi_save_")) return { expected_savings: choiceId === "fsi_save_100" ? "up to 100%" : `${choiceId.slice(-2)}%` }
    return value && value.length <= 500 ? { expected_savings: value } : null
  }
  if (step === "battery") {
    const selected = choiceId === "fsi_battery_yes" ? "yes" : choiceId === "fsi_battery_no" ? "no" : choiceId === "fsi_battery_unsure" ? "unsure" : null
    if (selected) return { battery_backup: selected }
    if (/^(ya|yes|iya|mau)$/i.test(value)) return { battery_backup: "yes" }
    if (/^(tidak|no|nggak|tidak perlu)$/i.test(value)) return { battery_backup: "no" }
    return lower === "belum tahu" || lower === "not sure" ? { battery_backup: "unsure" } : null
  }
  if (!value || value.length > 500) return null
  if (step === "need") return { project_need: value }
  if (step === "location") return { location: value }
  if (step === "property") return { property_type: value }
  if (step === "bill") return /\bkwh\b/i.test(value) ? { monthly_consumption_kwh: value } : { monthly_pln_bill_idr: value }
  if (step === "connection") return { electrical_connection: value }
  if (step === "timeline") return { installation_timeline: value }
  return null
}

export type IntakeResult = "handled" | "complete" | "continue" | "blocked" | "handoff"

export async function handleChatIntake(input: {
  store: WaStore
  api: CloudApi
  pending: PendingReply
  start: boolean
  now: Date
  saveEmail?: (leadId: number, email: string) => Promise<void>
}): Promise<IntakeResult> {
  const { store, api, pending, now } = input
  const conversation = await store.getConversation(pending.conversationId)
  if (!conversation || conversation.mode !== "bot") return "continue"
  const saved = await store.getQualification(conversation.id)
  const raw = saved?.answers && typeof saved.answers === "object" && !Array.isArray(saved.answers) ? saved.answers : {}
  const answers = cleanAnswers(raw)
  const step = currentStep(raw)
  if (!input.start && (!step || step === "done")) return "continue"

  const ask = async (target: Exclude<Step, "done">, language: Language) => {
    const sent = await sendAndRecord({ store, api, conversation, content: question(target, language), sender: { type: "bot" }, now })
    if (!sent.result.ok) return false
    await store.saveQualification(conversation.id, conversation.lead_id, { ...raw, ...answers, _intake_step: target })
    await store.updateConversation(conversation.id, { ai_pending_since: null })
    return true
  }

  if (input.start) return await ask("language", "id") ? "handled" : "blocked"
  if (!step || step === "done") return "continue"

  if (/^(human|agent|sales|person|admin|staf|staff|bicara dengan staf|talk to a person|talk to sales)$/i.test((pending.body ?? "").trim())) {
    await store.updateConversation(conversation.id, { mode: "human", ai_pending_since: null })
    await safeLog(store, {
      type: "handoff_requested", conversationId: conversation.id, leadId: conversation.lead_id,
      severity: "warning", needsReview: true,
      summary: "The customer asked for an FSI person during WhatsApp intake.",
    })
    await sendAndRecord({ store, api, conversation,
      content: { type: "text", body: languageOf(answers) === "en" ? "An FSI team member will reply here." : "Tim FSI akan membalas Anda di sini." },
      sender: { type: "bot" }, now })
    return "handoff"
  }

  const answer = parseAnswer(step, pending.body ?? "", pending.choiceId)
  if (!answer) return await ask(step, languageOf(answers)) ? "handled" : "blocked"
  const updated = { ...answers, ...answer }
  const nextStep = next[step]
  if (nextStep !== "done") {
    const sent = await sendAndRecord({ store, api, conversation, content: question(nextStep, languageOf(updated)), sender: { type: "bot" }, now })
    if (!sent.result.ok) return "blocked"
    await store.saveQualification(conversation.id, conversation.lead_id, { ...raw, ...updated, _intake_step: nextStep })
    if (answer.contact_name) await store.updateConversation(conversation.id, { profile_name: answer.contact_name })
    await store.updateConversation(conversation.id, { ai_pending_since: null })
    return "handled"
  }

  // At the final answer, attach or create the CRM lead once and save all fields.
  const linked = await findOrCreateLead({ store, conversation, now, handoffRequested: false }, { customer_name: updated.contact_name })
  const leadId = "lead_id" in linked ? linked.lead_id : conversation.lead_id
  await store.saveQualification(conversation.id, leadId ?? null, { ...raw, ...updated, _intake_step: "done" })
  if (leadId && updated.contact_email) await input.saveEmail?.(leadId, updated.contact_email)
  return "complete"
}
