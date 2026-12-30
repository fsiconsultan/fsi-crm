// The parts of Meta's webhook payload this app reads. Everything is optional
// because Meta adds fields and message types over time, and an unknown shape
// must never crash the webhook.

type RawMessage = {
  from?: string
  id?: string
  timestamp?: string
  type?: string
  text?: { body?: string }
  button?: { text?: string }
  interactive?: { button_reply?: { id?: string; title?: string }; list_reply?: { id?: string; title?: string }; nfm_reply?: { response_json?: string } }
  image?: { id?: string; caption?: string }
  video?: { caption?: string }
  document?: { caption?: string }
}

type RawStatus = {
  id?: string
  status?: string
  timestamp?: string
  recipient_id?: string
  errors?: Array<{ code?: number; title?: string; message?: string; error_data?: { details?: string } }>
}

type RawValue = {
  metadata?: { phone_number_id?: string }
  contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>
  messages?: RawMessage[]
  statuses?: RawStatus[]
}

export type WebhookPayload = {
  object?: string
  entry?: Array<{ changes?: Array<{ field?: string; value?: RawValue }> }>
}

export type InboundMessage = {
  kind: "message"
  waMessageId: string
  from: string
  profileName: string | null
  phoneNumberId: string | null
  // "text" for anything that carries words (text, button and list replies);
  // otherwise Meta's own type name (image, audio, location, ...).
  mediaId?: string
  messageType: string
  body: string | null
  timestamp: string | null
  flowAnswers?: { name: string; email: string; need: string; flowToken: string }
  choiceId?: string | null
}

export type StatusUpdate = {
  kind: "status"
  waMessageId: string
  status: "sent" | "delivered" | "read" | "failed"
  errorCode: string | null
  errorMessage: string | null
}

export type WebhookEvent = InboundMessage | StatusUpdate

const STATUSES = ["sent", "delivered", "read", "failed"] as const

function toIso(seconds: string | undefined) {
  const n = Number(seconds)
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : null
}

function readMessage(raw: RawMessage, value: RawValue): InboundMessage | null {
  if (!raw.id || !raw.from) return null

  let flowAnswers: InboundMessage["flowAnswers"]
  const response = raw.interactive?.nfm_reply?.response_json
  if (response && response.length <= 6000) {
    try {
      const values = JSON.parse(response) as Record<string, unknown>
      const name = typeof values.name === "string" ? values.name.trim() : ""
      const email = typeof values.email === "string" ? values.email.trim().toLowerCase() : ""
      const need = typeof values.need === "string" ? values.need.trim() : ""
      const flowToken = typeof values.flow_token === "string" ? values.flow_token : ""
      if (name.length >= 2 && name.length <= 100 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 && need && need.length <= 2000 && /^fsi-intake:[0-9a-z-]{1,80}$/.test(flowToken)) {
        flowAnswers = { name, email, need, flowToken }
      }
    } catch { /* Other Flows can share this webhook; ignore their payload. */ }
  }

  const words =
    flowAnswers?.need ??
    raw.text?.body ??
    raw.button?.text ??
    raw.interactive?.button_reply?.title ??
    raw.interactive?.list_reply?.title ??
    null
  const caption = raw.image?.caption ?? raw.video?.caption ?? raw.document?.caption ?? null
  const contact = value.contacts?.find((c) => c.wa_id === raw.from) ?? value.contacts?.[0]

  return {
    kind: "message",
    waMessageId: raw.id,
    from: raw.from.replace(/\D/g, ""),
    profileName: contact?.profile?.name ?? null,
    phoneNumberId: value.metadata?.phone_number_id ?? null,
    messageType: words !== null ? "text" : (raw.type ?? "unknown"),
    body: words ?? caption,
    mediaId: raw.type === "image" && /^\d+$/.test(raw.image?.id ?? "") ? raw.image?.id : undefined,
    timestamp: toIso(raw.timestamp),
    flowAnswers,
    choiceId: raw.interactive?.button_reply?.id ?? raw.interactive?.list_reply?.id ?? null,
  }
}

function readStatus(raw: RawStatus): StatusUpdate | null {
  const status = STATUSES.find((s) => s === raw.status)
  if (!raw.id || !status) return null

  const error = raw.errors?.[0]
  return {
    kind: "status",
    waMessageId: raw.id,
    status,
    errorCode: error?.code !== undefined ? String(error.code) : null,
    errorMessage: error ? (error.error_data?.details ?? error.message ?? error.title ?? null) : null,
  }
}

// Flattens a webhook body into the events we handle. Anything it does not
// recognise is skipped, never thrown on.
//
// Only WhatsApp Business "messages" changes are read. When phoneNumberId is
// given (WHATSAPP_PHONE_NUMBER_ID), changes for any other number on the same
// Meta app are skipped and reported through onOtherNumber.
export function parseWebhook(
  payload: unknown,
  options: { phoneNumberId?: string; onOtherNumber?: (phoneNumberId: string | null) => void } = {},
): WebhookEvent[] {
  const events: WebhookEvent[] = []
  const body = payload as WebhookPayload | null
  if (!body || typeof body !== "object" || !Array.isArray(body.entry)) return events
  if (body.object !== "whatsapp_business_account") return events

  for (const entry of body.entry) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== "messages") continue
      const value = change?.value
      if (!value || typeof value !== "object") continue
      const number = value.metadata?.phone_number_id ?? null
      if (options.phoneNumberId && number !== options.phoneNumberId) {
        options.onOtherNumber?.(number)
        continue
      }

      for (const raw of Array.isArray(value.messages) ? value.messages : []) {
        const message = readMessage(raw ?? {}, value)
        if (message) events.push(message)
      }
      for (const raw of Array.isArray(value.statuses) ? value.statuses : []) {
        const status = readStatus(raw ?? {})
        if (status) events.push(status)
      }
    }
  }

  return events
}
