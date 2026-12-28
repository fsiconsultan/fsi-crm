import { randomUUID, createHash } from "node:crypto"
import { after } from "next/server"
import OpenAI from "openai"
import { openAiModelFromEnv } from "@/lib/ai/openai-model"
import { answerInbound } from "@/lib/ai/reply"
import { loadAiRuntimeConfig } from "@/lib/ai/runtime-config"
import { DOCUMENT_BUCKET } from "@/lib/data/documents"
import { notifierFromEnv } from "@/lib/push/server"
import { siteVisitBooking } from "@/lib/schedules/ai-booking"
import { createAdminClient } from "@/lib/whatsapp/admin-client"
import { createSupabaseStore } from "@/lib/whatsapp/supabase-store"
import { imageKind } from "@/lib/website-lead/handler"

export const maxDuration = 60

const ORIGINS = new Set(["https://frenchsolarindustry.com", "https://www.frenchsolarindustry.com"])
const MAX_PHOTO_BYTES = 4_000_000
const MAX_BODY_BYTES = 4_400_000
const hash = (value: string) => createHash("sha256").update(value).digest("hex")

function headers(origin: string) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "X-Chat-Token, Content-Type",
    "Cache-Control": "no-store",
    Vary: "Origin",
  }
}

function json(origin: string, body: unknown, status = 200) {
  return Response.json(body, { status, headers: headers(origin) })
}

export async function OPTIONS(request: Request) {
  const origin = request.headers.get("origin") ?? ""
  return ORIGINS.has(origin) ? new Response(null, { status: 204, headers: headers(origin) }) : new Response(null, { status: 403 })
}

export async function GET(request: Request) {
  const origin = request.headers.get("origin") ?? ""
  if (!ORIGINS.has(origin)) return new Response(null, { status: 403 })
  const token = request.headers.get("x-chat-token") ?? ""
  if (!/^[a-f0-9]{64}$/.test(token)) return json(origin, { error: "Chat session expired." }, 401)
  const messageId = new URL(request.url).searchParams.get("messageId") ?? ""
  if (!/^[0-9a-f-]{36}$/.test(messageId)) return json(origin, { error: "Invalid photo." }, 400)
  const db = createAdminClient()
  if (!db) return json(origin, { error: "Chat is temporarily unavailable." }, 503)
  const session = await db.from("web_chat_sessions").select("conversation_id")
    .eq("token_hash", hash(token)).gt("expires_at", new Date().toISOString()).maybeSingle()
  if (session.error || !session.data) return json(origin, { error: "Chat session expired." }, 401)
  const message = await db.from("wa_messages").select("wa_message_id")
    .eq("id", messageId).eq("conversation_id", session.data.conversation_id).eq("message_type", "image").maybeSingle()
  const path = message.data?.wa_message_id?.replace(/^web-photo:/, "") ?? ""
  if (message.error || !message.data?.wa_message_id?.startsWith("web-photo:")
    || !/^\d+\/meter-chat-[0-9a-f-]{36}\.(jpg|png|webp)$/.test(path)) return json(origin, { error: "Photo not found." }, 404)
  const photo = await db.storage.from(DOCUMENT_BUCKET).download(path)
  if (photo.error || !photo.data) return json(origin, { error: "Photo not found." }, 404)
  const mimeType = path.endsWith(".png") ? "image/png" : path.endsWith(".webp") ? "image/webp" : "image/jpeg"
  return new Response(await photo.data.arrayBuffer(), { headers: {
    ...headers(origin), "Content-Type": mimeType, "Cache-Control": "private, max-age=300", "X-Content-Type-Options": "nosniff",
  } })
}

async function inspectMeterPhoto(bytes: Uint8Array, mimeType: string) {
  const apiKey = process.env.OPENAI_API_KEY
  if (!apiKey) return "Automatic meter reading is unavailable. Ask the customer for the meter label or route to sales."
  try {
    const client = new OpenAI({ apiKey, timeout: 20_000, maxRetries: 0 })
    const image = `data:${mimeType};base64,${Buffer.from(bytes).toString("base64")}`
    const response = await client.responses.create({
      model: "gpt-4.1-mini",
      input: [{ role: "user", content: [
        { type: "input_text", text: "Inspect this electricity meter photo for a solar sales consultation. State whether the visible label clearly indicates single-phase, three-phase, or unclear. Quote only legible markings that support the classification. Mention if the meter label is not visible. Do not infer phase from wiring, invent specifications, or give installation advice. Return one short plain-text observation." },
        { type: "input_image", image_url: image, detail: "high" },
      ] }],
      max_output_tokens: 250,
    })
    return response.output_text.trim().slice(0, 1000) || "Meter markings were not readable. Ask the customer for a clearer photo."
  } catch (error) {
    console.error("Website chat meter image inspection failed", error)
    return "Automatic meter reading is unavailable. Ask the customer for the meter label or route to sales."
  }
}

export async function POST(request: Request) {
  const origin = request.headers.get("origin") ?? ""
  if (!ORIGINS.has(origin)) return new Response(null, { status: 403 })
  const token = request.headers.get("x-chat-token") ?? ""
  if (!/^[a-f0-9]{64}$/.test(token)) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
  const length = Number(request.headers.get("content-length"))
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return json(origin, { error: "Photo is too large." }, 413)
  if (!(request.headers.get("content-type") ?? "").startsWith("multipart/form-data")) return json(origin, { error: "Choose a meter photo." }, 400)
  const db = createAdminClient()
  if (!db) return json(origin, { error: "Chat is temporarily unavailable." }, 503)
  const now = new Date()
  const session = await db.from("web_chat_sessions").select("conversation_id")
    .eq("token_hash", hash(token)).gt("expires_at", now.toISOString()).maybeSingle()
  if (session.error || !session.data) return json(origin, { error: "Chat session expired. Please start a new chat." }, 401)
  const conversationId = session.data.conversation_id
  const conversation = await db.from("wa_conversations").select("lead_id")
    .eq("id", conversationId).eq("source", "website").single()
  if (conversation.error || !conversation.data?.lead_id) return json(origin, { error: "Could not connect photo to customer." }, 503)
  const recent = await db.from("wa_messages").select("id", { count: "exact", head: true })
    .eq("conversation_id", conversationId).eq("message_type", "image")
    .gte("created_at", new Date(now.getTime() - 86_400_000).toISOString())
  if (recent.error) return json(origin, { error: "Chat is temporarily unavailable." }, 503)
  if ((recent.count ?? 0) >= 5) return json(origin, { error: "Photo limit reached for this chat today." }, 429)

  let photo: FormDataEntryValue | null
  let caption = ""
  try {
    const form = await request.formData()
    photo = form.get("photo")
    caption = String(form.get("caption") ?? "").trim()
  }
  catch { return json(origin, { error: "Could not read the photo." }, 400) }
  if (caption.length > 2000) return json(origin, { error: "Photo caption is too long." }, 400)
  if (!(photo instanceof File) || !photo.size || photo.size > MAX_PHOTO_BYTES) return json(origin, { error: "Choose a photo under 4 MB." }, 400)
  const bytes = new Uint8Array(await photo.arrayBuffer())
  const kind = imageKind(bytes)
  if (!kind || !["image/jpeg", "image/png", "image/webp"].includes(kind.mimeType)) return json(origin, { error: "Choose a JPG, PNG, or WebP photo." }, 400)

  const path = `${conversation.data.lead_id}/meter-chat-${randomUUID()}.${kind.extension}`
  const upload = await db.storage.from(DOCUMENT_BUCKET).upload(path, bytes, { contentType: kind.mimeType })
  if (upload.error) { console.error("Website chat photo upload failed", upload.error); return json(origin, { error: "Could not save the photo." }, 503) }
  const document = await db.from("customer_documents").insert({
    customer_id: conversation.data.lead_id, document_type: "Meter Photo", file_name: `Meter photo (chat).${kind.extension}`,
    file_path: path, file_size: bytes.byteLength, mime_type: kind.mimeType, uploaded_by: null,
  })
  if (document.error) { console.error("Website chat photo record failed", document.error); return json(origin, { error: "Could not attach the photo to the customer." }, 503) }

  const observation = await inspectMeterPhoto(bytes, kind.mimeType)
  const body = `Customer uploaded a meter photo.\nCustomer caption: ${JSON.stringify(caption)}\nAutomated visual observation (verify before using in a proposal): ${observation}`
  const store = createSupabaseStore(db)
  const message = await store.insertMessage({
    conversationId, direction: "inbound", senderType: "customer", messageType: "image",
    body, waMessageId: `web-photo:${path}`, status: "received", waTimestamp: now.toISOString(),
  })
  if (!message) return json(origin, { error: "Photo saved, but the message could not be added to chat." }, 503)
  await store.updateConversation(conversationId, {
    last_inbound_at: now.toISOString(), last_message_at: now.toISOString(),
    last_message_preview: "Meter photo uploaded", ai_pending_since: now.toISOString(),
  })
  after(async () => {
    const isAutoChatEnabled = async () => {
      const setting = await db.from("ai_chat_settings").select("website_enabled").eq("id", 1).maybeSingle()
      return !setting.error && setting.data?.website_enabled === true
    }
    await answerInbound({ conversationId, messageId: message.id }, {
      store, api: null, model: null, modelFromRuntime: (runtime) => openAiModelFromEnv(runtime?.settings.model), now: () => new Date(),
      isAutoChatEnabled, notifier: notifierFromEnv(db), deadline: Date.now() + 35_000,
      loadAiRuntimeConfig: () => loadAiRuntimeConfig(db), booking: siteVisitBooking(new URL(request.url).origin),
    })
  })
  return json(origin, { ok: true, observation })
}
