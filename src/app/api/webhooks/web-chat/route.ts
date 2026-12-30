import { createHash, randomBytes } from "node:crypto"
import { after } from "next/server"
import { openAiModelFromEnv } from "@/lib/ai/openai-model"
import { answerInbound } from "@/lib/ai/reply"
import { loadAiRuntimeConfig } from "@/lib/ai/runtime-config"
import { normalizePhone } from "@/lib/phone"
import { notifierFromEnv } from "@/lib/push/server"
import { siteVisitBooking } from "@/lib/schedules/ai-booking"
import { createAdminClient } from "@/lib/whatsapp/admin-client"
import { createSupabaseStore } from "@/lib/whatsapp/supabase-store"
import { createSupabaseWebsiteLeadStore } from "@/lib/website-lead/store"

export const maxDuration = 60

const ORIGINS = new Set(["https://frenchsolarindustry.com", "https://www.frenchsolarindustry.com"])
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const tokenOk = (value: string) => /^[a-f0-9]{64}$/.test(value)
const emailOk = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)

function unavailable(origin: string, stage: string, error: unknown) {
  console.error(`Website chat ${stage} failed`, error)
  return json(origin, { error: "Chat is temporarily unavailable." }, 503)
}

function headers(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Chat-Token",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    Vary: "Origin",
  }
}

function json(origin: string, body: unknown, status = 200) {
  return Response.json(body, { status, headers: headers(origin) })
}

function allowed(request: Request) {
  const origin = request.headers.get("origin") ?? ""
  return ORIGINS.has(origin) ? origin : null
}

export async function OPTIONS(request: Request) {
  const origin = allowed(request)
  return origin ? new Response(null, { status: 204, headers: headers(origin) }) : new Response(null, { status: 403 })
}

export async function GET(request: Request) {
  const origin = allowed(request)
  if (!origin) return new Response(null, { status: 403 })
  const token = request.headers.get("x-chat-token") ?? ""
  if (!tokenOk(token)) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
  const db = createAdminClient()
  if (!db) return json(origin, { error: "Chat is temporarily unavailable." }, 503)

  const session = await db.from("web_chat_sessions").select("conversation_id")
    .eq("token_hash", hash(token)).gt("expires_at", new Date().toISOString()).maybeSingle()
  if (session.error || !session.data) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
  const [thread, conversation] = await Promise.all([
    db.from("wa_messages").select("id, direction, sender_type, body, message_type, created_at, status")
      .eq("conversation_id", session.data.conversation_id).order("created_at").limit(100),
    db.from("wa_conversations").select("mode, taken_over_by, last_read_at")
      .eq("id", session.data.conversation_id).single(),
  ])
  if (thread.error || conversation.error) return json(origin, { error: "Could not load chat." }, 503)
  const messages = (thread.data ?? []).filter((m) => m.status !== "failed")
  return json(origin, {
    messages: messages.map((m) => {
      const createdAt = new Date(m.created_at).getTime()
      const seenByHuman = !!conversation.data?.last_read_at && new Date(conversation.data.last_read_at).getTime() >= createdAt
      const seenByAssistant = messages.some((reply) => reply.direction === "outbound" && reply.sender_type === "bot" && new Date(reply.created_at).getTime() > createdAt)
      const chatStatus = seenByHuman || seenByAssistant ? "seen" : "sent"
      if (m.message_type !== "image") return m.direction === "inbound" ? { ...m, chat_status: chatStatus } : m
      const encoded = m.body?.split("\n")[1]?.replace(/^Customer caption: /, "")
      let caption = ""
      try {
        if (encoded) {
          const parsed: unknown = JSON.parse(encoded)
          if (typeof parsed === "string") caption = parsed
        }
      }
      catch { /* An older photo has no caption. */ }
      return { ...m, photo_caption: caption, ...(m.direction === "inbound" ? { chat_status: chatStatus } : {}) }
    }),
    handledBy: conversation.data?.mode === "human" ? "team" : "assistant",
    waitingForSales: conversation.data?.mode === "human" && !conversation.data.taken_over_by,
  })
}

export async function DELETE(request: Request) {
  const origin = allowed(request)
  if (!origin) return new Response(null, { status: 403 })
  const token = request.headers.get("x-chat-token") ?? ""
  if (!tokenOk(token)) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
  const db = createAdminClient()
  if (!db) return json(origin, { error: "Chat is temporarily unavailable." }, 503)

  // Revoke browser access while retaining the conversation and its transcript
  // for the CRM sales team. A new chat creates a new session and matches the lead.
  const ended = await db.from("web_chat_sessions").delete()
    .eq("token_hash", hash(token)).gt("expires_at", new Date().toISOString())
    .select("conversation_id").maybeSingle()
  if (ended.error) return unavailable(origin, "session end", ended.error)
  if (!ended.data) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
  return json(origin, { ok: true })
}

export async function POST(request: Request) {
  const origin = allowed(request)
  if (!origin) return new Response(null, { status: 403 })
  const db = createAdminClient()
  if (!db) return json(origin, { error: "Chat is temporarily unavailable." }, 503)
  let payload: Record<string, unknown>
  try {
    payload = await request.json()
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Invalid input")
  } catch {
    return json(origin, { error: "Invalid chat request." }, 400)
  }
  // A hidden field stops basic form bots without exposing the CRM or OpenAI key.
  if (payload.website) return json(origin, { error: "Invalid chat request." }, 400)

  const store = createSupabaseStore(db)
  const now = new Date()
  let text = typeof payload.message === "string" ? payload.message.trim() : ""
  let gpsLocation: string | null = null
  if (payload.action === "message" && (payload.latitude !== undefined || payload.longitude !== undefined)) {
    const latitude = payload.latitude, longitude = payload.longitude
    if (typeof latitude !== "number" || typeof longitude !== "number" || !Number.isFinite(latitude) || !Number.isFinite(longitude)
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return json(origin, { error: "Invalid GPS location." }, 400)
    }
    const coordinates = `${latitude.toFixed(6)}, ${longitude.toFixed(6)}`
    gpsLocation = `GPS: ${coordinates}`
    text = `My property location (GPS): ${coordinates}. Map: https://www.google.com/maps?q=${latitude.toFixed(6)},${longitude.toFixed(6)}`
  }
  if (!text || text.length > 2000) return json(origin, { error: "Write a message under 2,000 characters." }, 400)
  let conversationId: string
  let token: string | undefined

  if (payload.action === "start") {
    const name = typeof payload.name === "string" ? payload.name.trim() : ""
    const rawPhone = typeof payload.phone === "string" ? payload.phone.trim() : ""
    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : ""
    const phone = normalizePhone(rawPhone)
    if (name.length < 2 || name.length > 100 || (rawPhone.length > 0 && !phone) || rawPhone.length > 30 || email.length > 254 || !emailOk(email)) {
      return json(origin, { error: "Enter your name and email, and check the WhatsApp number if provided." }, 400)
    }
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown"
    const ipHash = hash(ip)
    const dayAgo = new Date(now.getTime() - 86_400_000).toISOString()
    const recent = await db.from("web_chat_sessions").select("token_hash", { count: "exact", head: true })
      .eq("ip_hash", ipHash).gte("created_at", dayAgo)
    if (recent.error) return unavailable(origin, "rate check", recent.error)
    if ((recent.count ?? 0) >= 5) return json(origin, { error: "Too many new chats today. Please try again later." }, 429)

    // The database RPC matches by phone or email and writes the lead through
    // its security-definer trigger path. A direct insert fails for service_role.
    let lead: Awaited<ReturnType<ReturnType<typeof createSupabaseWebsiteLeadStore>["ingest"]>>
    try {
      lead = await createSupabaseWebsiteLeadStore(db).ingest({
        submissionId: randomBytes(18).toString("hex"), form: "chat", source: "website_chat",
        name, phone: rawPhone, email, location: null,
        note: `Website chat started. Need: ${text}`, quoteDetails: null,
      })
    } catch (error) {
      return unavailable(origin, "lead ingest", error)
    }
    conversationId = crypto.randomUUID()
    const conversation = await db.from("wa_conversations").insert({
      id: conversationId, wa_id: `web:${conversationId}`, source: "website", profile_name: name,
      lead_id: lead.leadId, mode: "bot", last_inbound_at: now.toISOString(),
      last_message_at: now.toISOString(), last_message_preview: text.slice(0, 140),
      ai_pending_since: now.toISOString(),
    }).select("id").single()
    if (conversation.error) return unavailable(origin, "conversation insert", conversation.error)
    try {
      await store.saveQualification(conversationId, lead.leadId, {
        customer_kind: lead.created ? "new" : "existing",
        contact_name: name, contact_email: email, project_need: text,
        preferred_language: payload.language === "id" ? "Indonesian" : payload.language === "fr" ? "French" : "English",
      })
      await store.logEvent({
        type: lead.created ? "lead_created" : "lead_linked",
        conversationId, leadId: lead.leadId,
        summary: lead.created ? `New website chat customer linked to lead #${lead.leadId}.` : `Existing customer matched to lead #${lead.leadId} from website chat.`,
        detail: { source: "website", customer_kind: lead.created ? "new" : "existing", other_matches: lead.otherMatches },
      })
    } catch (error) {
      return unavailable(origin, "qualification", error)
    }
    token = randomBytes(32).toString("hex")
    const session = await db.from("web_chat_sessions").insert({
      token_hash: hash(token), conversation_id: conversationId, ip_hash: ipHash,
    })
    if (session.error) return unavailable(origin, "session insert", session.error)
  } else if (payload.action === "message") {
    const supplied = request.headers.get("x-chat-token") ?? ""
    if (!tokenOk(supplied)) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
    const session = await db.from("web_chat_sessions").select("conversation_id")
      .eq("token_hash", hash(supplied)).gt("expires_at", now.toISOString()).maybeSingle()
    if (session.error || !session.data) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
    conversationId = session.data.conversation_id
    const recent = await db.from("wa_messages").select("id, created_at", { count: "exact" })
      .eq("conversation_id", conversationId).eq("direction", "inbound")
      .gte("created_at", new Date(now.getTime() - 86_400_000).toISOString())
      .order("created_at", { ascending: false }).limit(1)
    if (recent.error) return json(origin, { error: "Chat is temporarily unavailable." }, 503)
    if ((recent.count ?? 0) >= 30 || (recent.data?.[0] && now.getTime() - new Date(recent.data[0].created_at).getTime() < 1500)) {
      return json(origin, { error: "Please wait before sending another message." }, 429)
    }
  } else {
    return json(origin, { error: "Invalid chat request." }, 400)
  }

  if (gpsLocation) {
    const conversation = await store.getConversation(conversationId)
    if (!conversation?.lead_id) return json(origin, { error: "Could not connect location to customer." }, 503)
    try {
      const existing = await store.getQualification(conversationId)
      await store.saveQualification(conversationId, conversation.lead_id, {
        ...((existing?.answers && typeof existing.answers === "object" && !Array.isArray(existing.answers)) ? existing.answers : {}),
        location: gpsLocation,
      })
      const saved = await db.from("leads").update({ location: gpsLocation }).eq("id", conversation.lead_id).is("location", null)
      if (saved.error) throw saved.error
    } catch (error) {
      return unavailable(origin, "GPS location", error)
    }
  }

  const message = await store.insertMessage({
    conversationId, direction: "inbound", senderType: "customer", messageType: "text",
    body: text, waMessageId: null, status: "received", waTimestamp: now.toISOString(),
  })
  if (!message) return json(origin, { error: "Could not save the message." }, 503)
  await store.updateConversation(conversationId, {
    last_inbound_at: now.toISOString(), last_message_at: now.toISOString(),
    last_message_preview: text.slice(0, 140), ai_pending_since: now.toISOString(),
  })

  after(async () => {
    const isAutoChatEnabled = async () => {
      const setting = await db.from("ai_chat_settings").select("website_enabled").eq("id", 1).maybeSingle()
      return !setting.error && setting.data?.website_enabled === true
    }
    await answerInbound({ conversationId, messageId: message.id }, {
      store, api: null, model: null, modelFromRuntime: (runtime) => openAiModelFromEnv(runtime?.settings.model), now: () => new Date(),
      isAutoChatEnabled, notifier: notifierFromEnv(db), deadline: Date.now() + 50_000,
      loadAiRuntimeConfig: () => loadAiRuntimeConfig(db),
      booking: siteVisitBooking(new URL(request.url).origin),
    })
  })
  return json(origin, { ok: true, ...(token ? { token } : {}) }, token ? 201 : 200)
}
