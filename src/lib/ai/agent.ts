import { customerName } from "@/lib/whatsapp/customer-name"
import { safeLog, type WaStore } from "@/lib/whatsapp/store"
import type { Conversation, Message } from "@/lib/whatsapp/types"
import type { ChatMessage, ChatModel } from "./model"
import { buildSystemPrompt } from "./prompt"
import { cleanAnswers } from "./qualification"
import type { RuntimeAiConfig } from "./runtime-config"
import type { ScheduleBooking } from "./seams"
import { requestHumanHandoff, TOOLS, type Notice, type ToolContext } from "./tools"

const HISTORY_LIMIT = 30
const MAX_ROUNDS = 6

// stopped: staff took over during the run, so it ended without a reply.
export type AgentResult = { reply: string | null; handoffRequested: boolean; stopped: boolean }

// Leave room after the last model call for the send and the bookkeeping.
const MIN_MODEL_TIME_MS = 2_000

function detectedLanguage(text: string | null | undefined): "Indonesian" | "French" | "English" {
  const value = (text ?? "").toLocaleLowerCase()
  if (/\b(saya|aku|tolong|minta|bisa|mau|terima kasih|bahasa|tolong|bantu|dengan|untuk|yang|dan|tidak|nggak|lokasi|harga)\b/.test(value)) return "Indonesian"
  if (/\b(bonjour|merci|je|vous|nous|besoin|aide|parler|équipe|equipe|maison|solaire|s'il vous plaît|svp|français)\b/.test(value)) return "French"
  return "English"
}

export class OutOfTimeError extends Error {
  constructor() {
    super("The assistant ran out of time before it could answer.")
  }
}

function toChat(message: Message): ChatMessage | null {
  if (message.direction === "inbound") {
    return {
      role: "user",
      content: message.body ?? `[The customer sent a ${message.message_type} message that you cannot open.]`,
    }
  }
  // A failed send never reached the customer, so it is not part of the conversation.
  if (message.status === "failed" || !message.body) return null
  return {
    role: "assistant",
    content: message.sender_type === "human" ? `[Sent by FSI staff] ${message.body}` : message.body,
  }
}

// One turn of the assistant: read the thread, call tools, return the text to
// send. It does not send anything itself; reply.ts does that.
export async function runAgent(input: {
  store: WaStore
  catalogueTest?: boolean
  customerHistory?: string
  model: ChatModel
  conversation: Conversation
  now: Date
  // Collects phone notifications for the caller to send after the reply.
  notices?: Notice[]
  // Epoch ms by which the run must be done (well under the function's maxDuration).
  deadline: number
  // The schedule service for the scheduling tools; null or missing means not set up.
  booking?: ScheduleBooking | null
  runtime?: RuntimeAiConfig | null
}): Promise<AgentResult> {
  const { store, model, now } = input
  const ctx: ToolContext = {
    store,
    conversation: input.conversation,
    now,
    handoffRequested: false,
    notices: input.notices,
    booking: input.booking ?? null,
  }

  const [recent, qualification] = await Promise.all([
    store.listMessages(ctx.conversation.id, HISTORY_LIMIT),
    store.getQualification(ctx.conversation.id),
  ])

  // The inbox keeps the complete transcript. Only pass the active session to the model.
  const raw = qualification?.answers
  const start = raw && typeof raw === "object" && !Array.isArray(raw) ? raw._session_start : null
  const boundary = recent.findIndex(message => message.id === start)
  const history = boundary >= 0 ? recent.slice(boundary) : recent
  const latestInbound = [...history].reverse().find((message) => message.direction === "inbound")
  const keyword = input.runtime?.settings.handover_keywords.find((entry) =>
    entry.trim() && latestInbound?.body?.toLocaleLowerCase().includes(entry.trim().toLocaleLowerCase()))
  if (keyword && !input.catalogueTest) {
    await requestHumanHandoff(ctx, { reason: `Customer used the configured handover keyword: ${keyword}` })
    const language = cleanAnswers(qualification?.answers).preferred_language || detectedLanguage(latestInbound?.body)
    const settings = input.runtime?.settings
    const reply = language === "French" ? settings?.handover_message_fr
      : language === "Indonesian" ? settings?.handover_message_id : settings?.handover_message_en
    return { reply: reply || (language === "French" ? "Un membre de l'équipe FSI vous répondra ici." : language === "Indonesian" ? "Tim FSI akan membalas Anda di sini." : "An FSI team member will reply here."), handoffRequested: true, stopped: false }
  }

  const messages: ChatMessage[] = [
    {
      role: "system",
      content: buildSystemPrompt({
        customerHistory: input.customerHistory,
        profileName: ctx.conversation.source === "whatsapp" ? customerName(cleanAnswers(qualification?.answers).contact_name) ?? null : ctx.conversation.profile_name,
        leadLinked: ctx.conversation.lead_id !== null,
        answers: cleanAnswers(qualification?.answers),
        today: now.toISOString().slice(0, 10),
        channel: ctx.conversation.source === "website" ? "website" : "whatsapp",
        runtime: input.runtime,
        question: latestInbound?.body ?? "",
      }),
    },
    ...(input.catalogueTest ? [{
      role: "system" as const,
      content: "Read-only WhatsApp catalogue test. Answer the latest product question directly using the official FSI catalogue rules. Do not run intake, collect customer data, offer bookings or claim to take actions. Ask only for a product clarification if needed.",
    }] : []),
    ...history.map(toChat).filter((m): m is ChatMessage => m !== null),
  ]

  const suggestionTool = input.runtime?.triggers.length ? {
    name: "suggest_pipeline_stage",
    description: "Suggest a CRM pipeline stage when a configured trigger clearly matches. Staff must review; this never changes the lead status.",
    parameters: {
      type: "object",
      properties: { rule_id: { type: "string", enum: input.runtime.triggers.map((rule) => rule.id) } },
      required: ["rule_id"], additionalProperties: false,
    },
  } : null
  const specs = input.catalogueTest ? [] : [...TOOLS.map(({ name, description, parameters }) => ({ name, description, parameters })), ...(suggestionTool ? [suggestionTool] : [])]

  // A person took over during the run: stop before doing anything else. The AI's
  // own handoff also sets mode human; that only counts once someone is named.
  const takenOver = async () => {
    const current = await store.getConversation(ctx.conversation.id)
    return !!current && current.mode === "human" && (!ctx.handoffRequested || current.taken_over_by !== null)
  }

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const left = input.deadline - Date.now()
    if (left < MIN_MODEL_TIME_MS) throw new OutOfTimeError()
    const reply = await model.complete({ messages, tools: specs, timeoutMs: left - MIN_MODEL_TIME_MS / 2 })

    if (input.catalogueTest || reply.toolCalls.length === 0) {
      return { reply: reply.content?.trim() || null, handoffRequested: ctx.handoffRequested, stopped: false }
    }
    if (await takenOver()) return { reply: null, handoffRequested: ctx.handoffRequested, stopped: true }

    messages.push({ role: "assistant", content: reply.content, toolCalls: reply.toolCalls })

    for (const call of reply.toolCalls) {
      let result: unknown
      try {
        const args = call.arguments ? JSON.parse(call.arguments) : {}
        if (call.name === "suggest_pipeline_stage") {
          const rule = input.runtime?.triggers.find((item) => item.id === args.rule_id)
          if (!rule || !suggestionTool) throw new Error("Unknown pipeline trigger rule")
          if (!ctx.conversation.lead_id) {
            result = { status: "refused", reason: "Link a lead first." }
          } else {
            await safeLog(store, {
              type: "pipeline_suggested", conversationId: ctx.conversation.id,
              leadId: ctx.conversation.lead_id, severity: "info", needsReview: true,
              summary: `AI suggested ${rule.target_status} for lead #${ctx.conversation.lead_id}; staff review required.`,
              detail: { rule_id: rule.id, rule_name: rule.name, target_status: rule.target_status },
            })
            result = { status: "suggested_for_review", target_status: rule.target_status }
          }
        } else {
          const tool = TOOLS.find((t) => t.name === call.name)
          if (!tool) throw new Error(`Unknown tool ${call.name}`)
          result = await tool.run(ctx, args && typeof args === "object" ? args : {})
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Unknown error"
        await safeLog(store, {
          type: "tool_failed",
          conversationId: ctx.conversation.id,
          leadId: ctx.conversation.lead_id,
          severity: "error",
          needsReview: true,
          summary: `The assistant's ${call.name} step failed: ${reason}`,
          detail: { tool: call.name, arguments: call.arguments },
        })
        result = { status: "error", message: "This step failed and nothing was saved." }
      }
      messages.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(result) })
    }
  }

  throw new Error(`The assistant did not finish within ${MAX_ROUNDS} tool rounds.`)
}
