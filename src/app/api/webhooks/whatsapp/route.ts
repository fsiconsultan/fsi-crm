import { send } from "@vercel/queue"
import { waitSeconds } from "@/lib/whatsapp/check-in"
import { lookupCustomer, syncContact } from "@/lib/whatsapp/customer"
import { inspectPhoto } from "@/lib/whatsapp/photo"
import { after } from "next/server"
import { openAiModelFromEnv } from "@/lib/ai/openai-model"
import { answerInbound } from "@/lib/ai/reply"
import { loadAiRuntimeConfig } from "@/lib/ai/runtime-config"
import { findOrCreateLead } from "@/lib/ai/tools"
import { cleanAnswers } from "@/lib/ai/qualification"
import { notifierFromEnv } from "@/lib/push/server"
import { siteVisitBooking } from "@/lib/schedules/ai-booking"
import { createAdminClient } from "@/lib/whatsapp/admin-client"
import { cloudApiFromEnv } from "@/lib/whatsapp/cloud-api"
import { handleChatIntake } from "@/lib/whatsapp/chat-intake"
import { createSupabaseStore } from "@/lib/whatsapp/supabase-store"
import { handleDelivery, handleVerification } from "@/lib/whatsapp/webhook"

// Callback URL for the Meta app: https://<host>/api/webhooks/whatsapp
// proxy.ts skips this path: Meta is not a signed-in user. The signature check
// in handleDelivery is what authenticates the caller.

// Time for the AI reply that runs after the 200 has been sent. The AI work gets
// a deadline well inside it, so a slow model ends in a logged error instead of
// the platform cutting the run off silently.
export const maxDuration = 60
const AI_BUDGET_MS = 50_000

export async function GET(request: Request) {
  const { status, body } = handleVerification(
    new URL(request.url).searchParams,
    process.env.WHATSAPP_VERIFY_TOKEN,
  )
  return new Response(body, { status })
}

export async function POST(request: Request) {
  const rawBody = await request.text()
  const admin = createAdminClient()
  const store = admin ? createSupabaseStore(admin) : null

  const { status, body, pending } = await handleDelivery({
    rawBody,
    signature: request.headers.get("x-hub-signature-256"),
    appSecret: process.env.WHATSAPP_APP_SECRET,
    store,
    now: new Date(),
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
  })

  if (admin && store && pending.length > 0) {
    const deadline = Date.now() + AI_BUDGET_MS
    after(async () => {
      const notifier = notifierFromEnv(admin)
      const booking = siteVisitBooking(new URL(request.url).origin)
      const isAutoChatEnabled = async () => {
        const { data, error } = await admin.from("ai_chat_settings").select("enabled").eq("id", 1).maybeSingle()
        if (error) {
          console.error("Could not read WhatsApp auto chat setting", error)
          return false
        }
        return data?.enabled === true
      }
      const api = cloudApiFromEnv()
      const deps = { store, api, model: null, modelFromRuntime: (runtime: Awaited<ReturnType<typeof loadAiRuntimeConfig>>) => openAiModelFromEnv(runtime?.settings.model), isAutoChatEnabled, loadAiRuntimeConfig: () => loadAiRuntimeConfig(admin), now: () => new Date(), notifier, deadline, booking }
      for (const item of pending) {
        if (item.flowAnswers) {
          try {
            const current = await store.getConversation(item.conversationId)
            if (current) {
              await store.updateConversation(current.id, { profile_name: item.flowAnswers.name })
              const linked = await findOrCreateLead({
                store, conversation: { ...current, profile_name: item.flowAnswers.name },
                now: new Date(), handoffRequested: false,
              }, { customer_name: item.flowAnswers.name })
              const leadId = typeof linked.lead_id === "number" ? linked.lead_id : null
              const previous = await store.getQualification(current.id)
              await store.saveQualification(current.id, leadId, {
                ...cleanAnswers(previous?.answers),
                ...(linked.status === "created" ? { customer_kind: "new" } : linked.status === "linked" ? { customer_kind: "existing" } : {}),
                contact_name: item.flowAnswers.name,
                contact_email: item.flowAnswers.email,
                project_need: item.flowAnswers.need,
              })
              if (leadId) {
                const updated = await admin.from("leads").update({ email: item.flowAnswers.email })
                  .eq("id", leadId).is("email", null)
                if (updated.error) console.error("Could not save WhatsApp Flow email", updated.error)
              }
            }
          } catch (error) {
            console.error("Could not save WhatsApp Flow intake", error)
          }
        }
        let customerHistory: string | undefined
        let liveCustomer = false
        let intakeResult: Awaited<ReturnType<typeof handleChatIntake>> = "continue"
        if (!item.flowAnswers && await isAutoChatEnabled()) {
          let claimedTestNumber: string | null = null
          try {
            const conversation = await store.getConversation(item.conversationId)
            if (conversation?.mode === "bot") {
              if (item.flowCandidate) {
                const { data, error } = await admin.from("wa_flow_test_numbers")
                  .update({ armed: false }).eq("wa_id", conversation.wa_id).eq("armed", true)
                  .select("wa_id").maybeSingle()
                if (error) console.error("Could not claim WhatsApp chat intake test number", error)
                claimedTestNumber = data?.wa_id ?? null
              }
              const membership = claimedTestNumber ? null : await admin.from("wa_flow_test_numbers")
                .select("wa_id").eq("wa_id", conversation.wa_id).maybeSingle()
              if (membership?.error) throw new Error("Could not verify test number")
              const test = !!(claimedTestNumber || membership?.data)
              const customer = test ? undefined : await lookupCustomer(admin, store, conversation)
              liveCustomer = !!customer && customer.kind !== "ambiguous"
              if (customer?.kind === "existing") customerHistory = JSON.stringify(customer.history)
              if (item.mediaId) {
                const observation = await inspectPhoto(item.mediaId)
                const { error } = await admin.from("wa_messages")
                  .update({ body: [item.body, "[Photo observation: " + observation + "]"].filter(Boolean).join("\n") })
                  .eq("conversation_id", conversation.id).eq("id", item.messageId).eq("message_type", "image")
                if (error) throw new Error("Could not record WhatsApp photo observation")
              }
              intakeResult = await handleChatIntake({
                store, api, pending: item, start: !!(item.inviteFlow || claimedTestNumber), now: new Date(),
                customer, isTestNumber: async () => test,
                saveEmail: async (leadId, email) => {
                  const updated = await admin.from("leads").update({ email }).eq("id", leadId).is("email", null)
                  if (updated.error) console.error("Could not save WhatsApp chat intake email", updated.error)
                },
              })
              if (claimedTestNumber && intakeResult === "handled") {
                await admin.from("wa_flow_test_numbers").update({ last_sent_at: new Date().toISOString() })
                  .eq("wa_id", claimedTestNumber)
              }
            }
          } catch (error) {
            intakeResult = "blocked"
            console.error("Could not process WhatsApp chat intake", error)
          } finally {
            if (claimedTestNumber && intakeResult !== "handled" && intakeResult !== "catalogue") {
              await admin.from("wa_flow_test_numbers").update({ armed: true }).eq("wa_id", claimedTestNumber)
            }
          }
        }
        // The customer's answer comes first; the staff notification follows it.
        if (intakeResult === "blocked") await store.updateConversation(item.conversationId, { ai_pending_since: null })
        let schedule = liveCustomer && intakeResult === "handled"
        if (intakeResult === "continue" || intakeResult === "complete" || intakeResult === "catalogue") {
          const outcome = await answerInbound(item, { ...deps, customerHistory, catalogueTest: intakeResult === "catalogue" })
          if (liveCustomer) await syncContact(admin, store, item.conversationId).catch(() => console.error("Contact sync failed"))
          schedule = outcome === "sent" && intakeResult !== "catalogue"
        }
        if (schedule) {
          const [last] = await store.listMessages(item.conversationId, 1)
          if (last?.sender_type === "bot") {
            await send("fsi-whatsapp-idle", { conversationId: item.conversationId, replyId: last.id },
              { delaySeconds: waitSeconds, retentionSeconds: 7200, idempotencyKey: last.id })
              .catch(() => console.error("Could not schedule WhatsApp check-in"))
          }
        }
        if (intakeResult === "handoff" && notifier) {
          const conversation = await store.getConversation(item.conversationId).catch(() => null)
          if (conversation) await notifier.handoff(conversation)
        }
        if (notifier && item.assignedTo) {
          const conversation = await store.getConversation(item.conversationId).catch(() => null)
          if (conversation) await notifier.assigned(conversation, item.assignedTo, null)
        }
      }
    })
  }

  return new Response(body, { status })
}
