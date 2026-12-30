import { cleanAnswers } from "@/lib/ai/qualification"
import { sendAndRecord } from "./outbound"
import type { CloudApi } from "./cloud-api"
import type { WaStore } from "./store"

export const waitSeconds = 30 * 60
const copy = {
  Indonesian: ["Ada lagi yang bisa saya bantu?", "Baik, terima kasih sudah menghubungi FSI. Kalau ada pertanyaan lagi, silakan chat kapan saja."],
  English: ["Is there anything else I can help you with?", "Thanks for contacting FSI. Feel free to message us again anytime."],
  French: ["Puis-je vous aider avec autre chose ?", "Merci d’avoir contacté FSI. N’hésitez pas à nous réécrire à tout moment."],
  Spanish: ["¿Puedo ayudarte con algo más?", "Gracias por contactar con FSI. Puedes volver a escribirnos cuando quieras."],
  Chinese: ["还有什么可以帮您的吗？", "感谢您联系 FSI，欢迎随时再来咨询。"],
}

export function sessionCopy(language?: string, body = "") {
  if (language && Object.hasOwn(copy, language)) return copy[language as keyof typeof copy]
  if (/\p{Script=Han}/u.test(body)) return copy.Chinese
  if (/\b(vous|votre|puis|bonjour|merci)\b/i.test(body)) return copy.French
  if (/[¿¡]|\b(puedo|gracias|para|tienes)\b/i.test(body)) return copy.Spanish
  if (/\b(you|your|please|can|the|thanks|what)\b/i.test(body)) return copy.English
  return copy.Indonesian
}
export const isCheckIn = (body: string | null) => Object.values(copy).some(([question]) => question === body)
export const farewell = (body: string) => /^(?:(?:(?:sudah|udah)[, ]+)?(?:(?:tidak|ga|gak|ngga|nggak) ada lagi|cukup|selesai)|(?:sudah|udah)[, ]+(?:tidak|ga|gak|ngga|nggak) ada|stop|bye|that['’]s all|nothing else|no thanks|non merci|c'est tout|no gracias|eso es todo|不用了|没有了)(?:[ ,.]+(?:terima kasih|makasih|thanks|thank you)(?: ya)?)?[.!。\s🙏]*$/iu.test(body.trim())
export const declined = (body: string) => /^(tidak|ga|gak|nggak|tidak ada|ga ada|gak ada|ngga ada|nggak ada|sudah|udah|no|nope|non|没有|不需要)(?:[ ,.]+(?:terima kasih|makasih|thanks|thank you|merci|gracias))?[.!。\s🙏]*$/iu.test(body.trim())

export type IdleJob = { conversationId: string; replyId: string }
export async function checkIn(store: WaStore, api: CloudApi, job: IdleJob, now: Date) {
  const c = await store.getConversation(job.conversationId)
  if (!c || c.mode !== "bot" || c.source !== "whatsapp" || c.ai_pending_since || !c.last_inbound_at) return
  const age = now.getTime() - Date.parse(c.last_inbound_at)
  if (age < waitSeconds * 1000 || age >= 7200000) return
  const [last] = await store.listMessages(c.id, 1)
  if (!last || last.id !== job.replyId || last.sender_type !== "bot" || last.status === "failed" || last.status === "pending") return
  const saved = (await store.getQualification(c.id))?.answers
  if (!saved || typeof saved !== "object" || Array.isArray(saved) || saved._closed || saved._checked_in || saved._intake_step === "language") return
  if (now.getTime() - Date.parse(last.created_at) < (waitSeconds - 5) * 1000) return
  const body = sessionCopy(cleanAnswers(saved).preferred_language, last.body ?? "")[0]
  if (isCheckIn(last.body) || last.body?.includes(body)) return
  const current = await store.getConversation(c.id)
  if (current?.mode !== "bot" || current.last_inbound_at !== c.last_inbound_at || (await store.listMessages(c.id, 1))[0]?.id !== last.id) return
  await store.saveQualification(c.id, c.lead_id, { ...saved, _checked_in: true })
  await sendAndRecord({ store, api, conversation: current, now, sender: { type: "bot" }, content: { type: "text", body } })
}
