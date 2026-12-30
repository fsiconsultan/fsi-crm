import { customerName, introduction } from "./customer-name"
import { declined, farewell, isCheckIn, sessionCopy } from "./check-in"
import type { Customer } from "./customer"
import { cleanAnswers, type QualificationAnswers } from "@/lib/ai/qualification"
import { findOrCreateLead } from "@/lib/ai/tools"
import type { PendingReply } from "./ingest"
import type { CloudApi } from "./cloud-api"
import { sendAndRecord, type OutboundContent } from "./outbound"
import { safeLog, type WaStore } from "./store"

type Step = "language" | "name" | "email" | "kind" | "need" | "location" | "property" | "bill" | "savings" | "connection" | "battery" | "timeline" | "done"
type Language = "id" | "en" | "fr" | "es" | "zh"
type Choice = { id: string; title: string }
type Prompt = Record<Language, string> & { buttons?: Record<Language, Choice[]> }

// The first contact is a short, predictable chat rather than a Meta Flow form.
// Internal progress lives beside qualification answers so it is tied to the
// conversation and survives webhook retries and server restarts.
const menu = "Pilih bahasa / Choose a language 👋\n1. Français\n2. Bahasa Indonesia\n3. English\n4. Español\n5. 中文（简体）"
const skipped = {
  id: "Tidak apa-apa, kita lanjut di WhatsApp saja ya.",
  en: "No problem, we can continue here on WhatsApp.",
  fr: "Pas de souci, on continue ici sur WhatsApp.",
  es: "Claro, podemos seguir por WhatsApp.",
  zh: "没关系，我们可以继续在 WhatsApp 上聊。",
}

const prompts: Record<Exclude<Step, "done">, Prompt> = {
  language: { id: menu, en: menu, fr: menu, es: menu, zh: menu },
  name: { es: "¿Cómo te llamas?", zh: "请问怎么称呼您？", id: "Siapa nama lengkap Anda?", en: "What is your full name?", fr: "Quel est votre nom complet ?" },
  email: { es: "Si quieres recibir la propuesta por correo, escribe tu dirección o pulsa Omitir.", zh: "如需通过邮件接收方案，请输入邮箱地址，也可以点“跳过”。", id: "Kalau ingin menerima proposal lewat email, boleh tulis alamatnya di sini. Kalau tidak, pilih Lewati.", en: "Want the proposal by email? Share your email address or tap Skip.", fr: "Pour recevoir le devis par e-mail, indiquez votre adresse e-mail ou appuyez sur Passer." },
  kind: { es: "¿Ya eres cliente de FSI o es tu primera consulta?", zh: "您是第一次咨询，还是已经是 FSI 的客户？", id: "Apakah Anda pelanggan baru atau sudah pernah menjadi pelanggan FSI?", en: "Are you a new or existing FSI customer?", fr: "Êtes-vous un nouveau client ou déjà client de FSI ?", buttons: {
    es: [{ id: "fsi_kind_new", title: "Nuevo cliente" }, { id: "fsi_kind_existing", title: "Ya soy cliente" }],
    zh: [{ id: "fsi_kind_new", title: "新客户" }, { id: "fsi_kind_existing", title: "老客户" }],
    id: [{ id: "fsi_kind_new", title: "Pelanggan baru" }, { id: "fsi_kind_existing", title: "Sudah pelanggan" }],
    en: [{ id: "fsi_kind_new", title: "New customer" }, { id: "fsi_kind_existing", title: "Existing customer" }],
    fr: [{ id: "fsi_kind_new", title: "Nouveau client" }, { id: "fsi_kind_existing", title: "Client existant" }],
  } },
  need: { es: "¿En qué podemos ayudarte con tu proyecto solar?", zh: "您想了解哪些太阳能产品或服务？", id: "Apa kebutuhan Anda terkait tenaga surya? Ceritakan singkat proyek atau produk yang dicari.", en: "What do you need help with? Briefly describe your solar project or the product you are looking for.", fr: "Quel est votre besoin ? Décrivez brièvement votre projet solaire ou le produit recherché." },
  location: { es: "¿En qué ciudad o zona está la propiedad?", zh: "项目位于哪个城市或地区？", id: "Di kota atau area mana properti Anda berada?", en: "Which city or area is your property in?", fr: "Dans quelle ville ou région se trouve votre propriété ?" },
  property: { es: "¿Es una casa, villa, hotel o local comercial?", zh: "是住宅、别墅、酒店还是商业楼？", id: "Jenis properti Anda apa (rumah, vila, hotel, atau bangunan komersial)?", en: "What type of property is it (house, villa, hotel, or commercial building)?", fr: "De quel type de propriété s'agit-il (maison, villa, hôtel ou bâtiment commercial) ?" },
  bill: { es: "¿Cuánto pagas al mes a PLN? También puedes indicar el consumo en kWh.", zh: "您每月的 PLN 电费大约是多少？也可以告诉我每月用电量（度）。", id: "Berapa rata-rata tagihan PLN Anda per bulan? Jika lebih mudah, kirim pemakaian kWh bulanan.", en: "What is your average monthly PLN bill? You can share monthly kWh usage instead.", fr: "Quel est le montant moyen de votre facture PLN mensuelle ? Vous pouvez aussi indiquer votre consommation en kWh." },
  savings: { es: "¿Cuánto te gustaría ahorrar en electricidad?", zh: "您希望节省多少电费？", id: "Berapa target penghematan listrik Anda?", en: "What is your electricity savings target?", fr: "Quel est votre objectif d'économies d'électricité ?", buttons: {
    es: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "Hasta el 100%" }],
    zh: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "最高 100%" }],
    id: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "Hingga 100%" }],
    en: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "Up to 100%" }],
    fr: [{ id: "fsi_save_50", title: "50%" }, { id: "fsi_save_70", title: "70%" }, { id: "fsi_save_100", title: "Jusqu'à 100%" }],
  } },
  connection: { es: "¿La conexión de PLN es monofásica o trifásica? Si no lo sabes, puedes enviar una foto del contador.", zh: "您的 PLN 供电是单相还是三相？不确定的话，可以发一张电表照片。", id: "Sambungan PLN Anda 1 fase atau 3 fase? Jika belum tahu, tulis 'belum tahu'; Anda bisa kirim foto meter untuk tim FSI.", en: "Is your PLN connection single-phase or three-phase? If unsure, type 'not sure'; you can send a meter photo for our team.", fr: "Votre raccordement PLN est-il monophasé ou triphasé ? Si vous ne savez pas, répondez « je ne sais pas ». Vous pouvez envoyer une photo du compteur à notre équipe." },
  battery: { es: "¿Quieres una batería de respaldo para los cortes de luz?", zh: "您需要备用电池来应对停电吗？", id: "Apakah Anda ingin baterai untuk cadangan saat PLN padam?", en: "Would you like battery backup during PLN outages?", fr: "Souhaitez-vous une batterie de secours en cas de coupure PLN ?", buttons: {
    es: [{ id: "fsi_battery_yes", title: "Sí" }, { id: "fsi_battery_no", title: "No" }, { id: "fsi_battery_unsure", title: "No lo sé" }],
    zh: [{ id: "fsi_battery_yes", title: "需要" }, { id: "fsi_battery_no", title: "不需要" }, { id: "fsi_battery_unsure", title: "不确定" }],
    id: [{ id: "fsi_battery_yes", title: "Ya" }, { id: "fsi_battery_no", title: "Tidak" }, { id: "fsi_battery_unsure", title: "Belum tahu" }],
    en: [{ id: "fsi_battery_yes", title: "Yes" }, { id: "fsi_battery_no", title: "No" }, { id: "fsi_battery_unsure", title: "Not sure" }],
    fr: [{ id: "fsi_battery_yes", title: "Oui" }, { id: "fsi_battery_no", title: "Non" }, { id: "fsi_battery_unsure", title: "Je ne sais pas" }],
  } },
  timeline: { es: "¿Cuándo te gustaría instalar el sistema?", zh: "您打算什么时候安装？", id: "Kapan Anda ingin mulai pemasangan?", en: "When would you like to install the system?", fr: "Quand souhaitez-vous faire installer le système ?" },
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
  if (answers.preferred_language === "Spanish") return "es"
  if (answers.preferred_language === "Chinese") return "zh"
  return answers.preferred_language === "French" ? "fr" : answers.preferred_language === "English" ? "en" : "id"
}

function question(step: Exclude<Step, "done">, language: Language): OutboundContent {
  const prompt = prompts[step]
  const body = prompt[language]
  if (step === "email") {
    const title = { id: "Lewati", en: "Skip", fr: "Passer", es: "Omitir", zh: "跳过" }[language]
    return { type: "buttons", body, buttons: [{ id: "fsi_skip_email", title }] }
  }
  const buttons = prompt.buttons?.[language]
  return buttons ? { type: "buttons", body, buttons } : { type: "text", body }
}

function parseAnswer(step: Exclude<Step, "done">, body: string, choiceId: string | null | undefined): Partial<QualificationAnswers> | null {
  const value = body.trim()
  const lower = value.toLowerCase()
  if (step === "language") {
    if (choiceId === "fsi_lang_es" || /^(4|es|español|espanol|spanish|spanyol)$/i.test(value)) return { preferred_language: "Spanish" }
    if (choiceId === "fsi_lang_zh" || /^(5|zh|中文|中文（简体）|简体中文|chinese|mandarin)$/i.test(value)) return { preferred_language: "Chinese" }
    if (choiceId === "fsi_lang_id" || /^(2|indonesia|bahasa indonesia|id)$/i.test(value)) return { preferred_language: "Indonesian" }
    if (choiceId === "fsi_lang_en" || /^(3|english|inggris|en)$/i.test(value)) return { preferred_language: "English" }
    if (choiceId === "fsi_lang_fr" || /^(1|français|francais|french|prancis|fr)$/i.test(value)) return { preferred_language: "French" }
    return null
  }
  if (step === "name") return value.length >= 2 && value.length <= 100 ? { contact_name: value } : null
  if (step === "email") return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? { contact_email: lower } : { email_skipped: "yes" }
  if (step === "kind") {
    if (choiceId === "fsi_kind_new" || /^(nuevo cliente|nuevo|新客户|new|new customer|baru|pelanggan baru|nouveau client)$/i.test(value)) return { customer_kind: "new" }
    if (choiceId === "fsi_kind_existing" || /^(ya soy cliente|老客户|existing|existing customer|lama|pelanggan lama|sudah pelanggan|client existant|déjà client|deja client)$/i.test(value)) return { customer_kind: "existing" }
    return null
  }
  if (step === "savings") {
    if (choiceId?.startsWith("fsi_save_")) return { expected_savings: choiceId === "fsi_save_100" ? "up to 100%" : `${choiceId.slice(-2)}%` }
    return value && value.length <= 500 ? { expected_savings: value } : null
  }
  if (step === "battery") {
    const selected = choiceId === "fsi_battery_yes" ? "yes" : choiceId === "fsi_battery_no" ? "no" : choiceId === "fsi_battery_unsure" ? "unsure" : null
    if (selected) return { battery_backup: selected }
    if (/^(sí|si|需要|是|ya|yes|iya|mau|oui)$/i.test(value)) return { battery_backup: "yes" }
    if (/^(不需要|否|tidak|no|nggak|tidak perlu|non)$/i.test(value)) return { battery_backup: "no" }
    return lower === "no lo sé" || lower === "不确定" || lower === "belum tahu" || lower === "not sure" || lower === "je ne sais pas" ? { battery_backup: "unsure" } : null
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

// Questions must be routed before free-text intake fields can absorb them.
function asksAboutProduct(text: string, step: Step | null) {
  if (!text || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return false
  if (/[?？¿]|型号|品牌|参数|多少钱|什么|多少/iu.test(text)
    || /\b(?:apa|apakah|berapa|bagaimana|which|what|how|quel|quelle|qué|cuánto|ada gak|ada ga|bisa jelaskan|info|detail|bandingkan|beda|perbedaan)\b/iu.test(text)) return true
  // A description of the project can legitimately contain equipment names.
  const describingNeed = step === "need"
  return /\b(?:produk|product[s]?|produit[s]?|productos?|katalog|catalog(?:ue)?|catálogo|merk|merek|brand|marque|marca|model|modèle|modelo|spek|specs?|spesifikasi|specifications?|caractéristiques|especificaciones|harga|price|prix|precio|jual|garansi|warranty|garantie|garantía)\b/iu.test(text)
    || (!describingNeed && /产品|逆变器|电池|太阳能|\b(?:sunelix|powerwall|inverter|onduleur|inversor|baterai|batter(?:y|ies|ie)|batería|panel|panels|panneaux?|charger|mppt|lifepo4|cbe2000)\b/iu.test(text))
    || /\b(?:fsi|ohu)-[\w-]+/iu.test(text)
}

export type IntakeResult = "catalogue" | "handled" | "complete" | "continue" | "blocked" | "handoff"

export async function handleChatIntake(input: {
  store: WaStore
  api: CloudApi
  pending: PendingReply
  start: boolean
  now: Date
  customer?: Customer
  isTestNumber?: () => Promise<boolean>
  saveEmail?: (leadId: number, email: string) => Promise<void>
}): Promise<IntakeResult> {
  const { store, api, pending, now } = input
  const conversation = await store.getConversation(pending.conversationId)
  if (!conversation || conversation.mode !== "bot") return "continue"
  const saved = await store.getQualification(conversation.id)
  const raw = saved?.answers && typeof saved.answers === "object" && !Array.isArray(saved.answers) ? saved.answers : {}
  const answers = cleanAnswers(raw)
  const step = currentStep(raw)
  const greeting = /^(hi|hai|halo|hallo|hello|hey|bonjour|salut|hola|你好|您好)[!！.,，。\s👋]*$/iu.test((pending.body ?? "").trim())
  const testNumber = await input.isTestNumber?.()
  const text = pending.body?.trim() ?? ""
  const customer = input.customer
  const afterCheck = raw._checked_in && !pending.sessionExpired && !raw._closed &&
    isCheckIn((await store.listMessages(conversation.id, 2)).reverse().find(m => m.direction === "outbound")?.body ?? null)
  if (!pending.mediaId && (((!step || step === "done") && farewell(text)) || (afterCheck && declined(text)))) {
    const body = sessionCopy(answers.preferred_language, text)[1]
    const sent = await sendAndRecord({ store, api, conversation, content: { type: "text", body }, sender: { type: "bot" }, now })
    await store.saveQualification(conversation.id, conversation.lead_id, { ...raw, _closed: true, _intake_step: "done" })
    await store.updateConversation(conversation.id, { ai_pending_since: null })
    return sent.result.ok ? "handled" : "blocked"
  }
  const restart = raw._closed === true || input.start || pending.sessionExpired || (greeting && (testNumber || (step && step !== "done")))
  const direct = testNumber && !greeting && !pending.choiceId && !pending.mediaId &&
    (asksAboutProduct(text, step) || (raw._catalogue_test && !restart) || (!step && !restart))
  if (!direct && !customer && !pending.mediaId && !restart && (!step || step === "done")) return "continue"

  if (customer?.kind === "ambiguous" || /^(人工|人工客服|客服|agente|asesor|hablar con una persona|human|agent|sales|person|admin|staf|staff|bicara dengan staf|talk to a person|talk to sales|conseiller|parler à une personne|parler a une personne)$/i.test((pending.body ?? "").trim())) {
    await store.updateConversation(conversation.id, { mode: "human", ai_pending_since: null })
    await safeLog(store, {
      type: "handoff_requested", conversationId: conversation.id, leadId: conversation.lead_id,
      severity: "warning", needsReview: true,
      summary: customer?.kind === "ambiguous" ? "Please verify the phone match before using CRM history." : "The customer asked for an FSI person during WhatsApp intake.",
    })
    await sendAndRecord({ store, api, conversation,
      content: { type: "text", body: languageOf(answers) === "zh" ? "FSI 团队会在这里回复您。" : languageOf(answers) === "es" ? "Un miembro del equipo de FSI te responderá aquí." : languageOf(answers) === "fr" ? "Un membre de l'équipe FSI vous répondra ici." : languageOf(answers) === "en" ? "An FSI team member will reply here." : "Tim FSI akan membalas Anda di sini." },
      sender: { type: "bot" }, now })
    return "handoff"
  }

  if (direct) {
    // Keep follow-ups in the same discussion. "Halo" clears this state and starts a full test.
    const prior = raw._catalogue_test && !restart ? raw : { _session_start: pending.messageId }
    await store.saveQualification(conversation.id, conversation.lead_id, {
      ...prior, ...(!restart && answers.preferred_language ? { preferred_language: answers.preferred_language } : {}),
      _catalogue_test: true, _intake_step: "done",
    })
    return "catalogue"
  }

  // Live chats use the agent for discovery and support. The scripted questionnaire is for registered testers.
  if ((customer && !testNumber) || pending.mediaId) {
    const fresh = restart || !step
    const known = customer?.kind === "existing" ? customer.answers : {}
    const same = !saved?.lead_id || saved.lead_id === conversation.lead_id
    const previous = same ? answers : {}
    const retained = cleanAnswers({ contact_name: previous.contact_name, contact_email: previous.contact_email,
      email_skipped: previous.email_skipped, location: previous.location, property_type: previous.property_type,
      electrical_connection: previous.electrical_connection, owned_product: previous.owned_product })
    const choice = !pending.mediaId && step === "language" && !restart ? parseAnswer("language", text, pending.choiceId) : null
    const showMenu = !pending.mediaId && greeting && (fresh || step === "language")
    const kind = !fresh && previous.customer_kind === "new" && customer?.kind === "existing" && raw._new_session
      ? "new" : customer?.kind
    const knownName = customerName(known.contact_name)
    const priorName = customerName(previous.contact_name)
    const name = (fresh ? knownName ?? priorName : priorName ?? knownName) ?? customerName(conversation.profile_name)
    const nextAnswers = {
      ...(fresh || !same ? { _session_start: pending.messageId } : raw),
      ...(fresh ? { ...retained, ...known } : { ...known, ...previous }), ...choice,
      contact_name: name, customer_kind: kind, _new_session: kind === "new",
      _intake_step: showMenu ? "language" : "done",
    }
    await store.saveQualification(conversation.id, conversation.lead_id, nextAnswers)
    if (!showMenu && !choice) return "continue"
    const content: OutboundContent = showMenu ? question("language", "id")
      : { type: "text", body: introduction(choice?.preferred_language, name) }
    const sent = await sendAndRecord({ store, api, conversation, content, sender: { type: "bot" }, now })
    await store.updateConversation(conversation.id, { ai_pending_since: null })
    return sent.result.ok ? "handled" : "blocked"
  }

  if (restart) {
    const sent = await sendAndRecord({ store, api, conversation, content: question("language", "id"), sender: { type: "bot" }, now })
    if (!sent.result.ok) return "blocked"
    // Retain contact preferences and one prior snapshot, without feeding the previous project to the assistant.
    const { contact_name, contact_email, email_skipped, customer_kind } = answers
    const contact = testNumber ? {} : cleanAnswers({ contact_name, contact_email, email_skipped, customer_kind })
    await store.saveQualification(conversation.id, conversation.lead_id, {
      ...contact, _intake_step: "language", _session_start: pending.messageId,
      _previous_answers: answers,
    })
    await store.updateConversation(conversation.id, { ai_pending_since: null })
    return "handled"
  }
  if (!step || step === "done") return "continue"

  const answer = parseAnswer(step, pending.body ?? "", pending.choiceId)
  if (!answer) {
    // Let the assistant respond to off-script messages instead of looping the same prompt.
    await store.saveQualification(conversation.id, conversation.lead_id, { ...raw, _intake_step: "done" })
    return "continue"
  }
  const updated = { ...answers, ...answer }
  let nextStep = next[step]
  if (nextStep === "name" && updated.contact_name) nextStep = "email"
  if (nextStep === "email" && (updated.email_skipped || updated.contact_email)) nextStep = "kind"
  if (nextStep === "kind" && updated.customer_kind) nextStep = "need"
  if (nextStep !== "done") {
    const language = languageOf(updated)
    const content = question(nextStep, language)
    if (answer.email_skipped && (content.type === "buttons" || content.type === "text")) content.body = skipped[language] + "\n\n" + content.body
    const sent = await sendAndRecord({ store, api, conversation, content, sender: { type: "bot" }, now })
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
