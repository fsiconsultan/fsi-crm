import type { Conversation, Message } from "./types"
import type { WaStore } from "./store"

// Website messages are delivered by the CRM database. The visitor's widget
// polls this same thread, so no Meta API call or WhatsApp 24-hour rule applies.
export async function sendWebAndRecord(input: {
  store: WaStore
  conversation: Conversation
  body: string
  sender: { type: "bot" } | { type: "human"; salesId: string }
  now: Date
}): Promise<Message> {
  if (input.conversation.source !== "website") throw new Error("This is not a website chat.")
  const message = await input.store.insertMessage({
    conversationId: input.conversation.id,
    direction: "outbound",
    senderType: input.sender.type,
    senderSalesId: input.sender.type === "human" ? input.sender.salesId : null,
    messageType: "text",
    body: input.body,
    waMessageId: null,
    status: "sent",
  })
  if (!message) throw new Error("The website reply could not be saved.")
  await input.store.updateConversation(input.conversation.id, {
    last_message_at: input.now.toISOString(),
    last_message_preview: input.body.slice(0, 140),
  })
  return message
}
