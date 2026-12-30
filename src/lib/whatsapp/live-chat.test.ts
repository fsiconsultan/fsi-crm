import { describe, expect, it, vi } from "vitest"
import { createMemoryStore } from "./testing/memory-store"
import { checkIn } from "./check-in"
import { customerFacts, type Customer } from "./customer"
import { downloadPhoto } from "./photo"
import { handleChatIntake } from "./chat-intake"
import { saveQualificationAnswers } from "../ai/tools"
import { parseWebhook } from "./payload"
import unknownTypes from "./testing/fixtures/unknown-types.json"

const now = new Date("2026-11-12T00:40:00Z")
async function setup() {
  const db = createMemoryStore()
  const store = db.store
  const c = await store.createConversation({ waId: "6281212345678", profileName: null, phoneNumberId: "phone", leadId: null, assignedSalesId: null })
  await store.updateConversation(c.id, { last_inbound_at: "2026-11-12T00:00:00Z" })
  const api = { sendText: vi.fn(async () => ({ ok: true as const, waMessageId: crypto.randomUUID() })), sendTemplate: vi.fn() }
  const receive = (body: string, customer: Customer = { kind: "new" }, start = false) => handleChatIntake({
    store, api, now, start, customer, pending: { conversationId: c.id, messageId: crypto.randomUUID(), body },
  })
  return { db, store, c, api, receive }
}

describe("WhatsApp customer support", () => {
  it.each([
    ["Abiano Putra", "Halo, Abiano!"],
    ["Élodie", "Halo, Élodie!"],
    ["王明", "Halo, 王明!"],
    ["✨✨", "Saya boleh panggil Anda siapa?"],
    ["0812345678", "Saya boleh panggil Anda siapa?"],
    ["xxx", "Saya boleh panggil Anda siapa?"],
    [null, "Saya boleh panggil Anda siapa?"],
  ])("handles WhatsApp profile %s after language selection", async (profile_name, expected) => {
    const { store, c, receive, api } = await setup()
    await store.updateConversation(c.id, { profile_name })
    await receive("Halo", { kind: "new" }, true)
    await receive("2")
    expect(api.sendText).toHaveBeenLastCalledWith(c.wa_id, expect.stringContaining(expected))
    expect(await receive("Saya cari panel")).toBe("continue")
    expect(api.sendText).toHaveBeenCalledTimes(2)
  })

  it("uses known contact and site facts without a scripted sales questionnaire", async () => {
    const { store, c, receive, api } = await setup()
    const facts = customerFacts({ id: 9, customer_name: "Ayu", email: null, location: "Bali", closing: null,
      quote_details: { address: "Ubud", meter_phase: "3", site_type: "villa", installation_type: "hybrid" },
      notes: "Staff only\nInverter service completed" })
    expect(facts.records).toEqual(["Inverter service completed"])
    expect(facts.requestedSystem).toBe("hybrid")
    expect(facts.answers.owned_product).toBeUndefined()
    const customer = { kind: "existing" as const, answers: facts.answers, history: { ...facts, completedVisits: ["site_survey"] } }
    expect(await receive("Inverter saya error", customer, true)).toBe("continue")
    expect(api.sendText).not.toHaveBeenCalled()
    expect((await store.getQualification(c.id))?.answers).toMatchObject({
      contact_name: "Ayu", location: "Ubud", property_type: "villa", customer_kind: "existing",
    })
  })

  it("links a new lead when the problem and need are learned", async () => {
    const { db, store, c, receive } = await setup()
    await receive("Halo", { kind: "new" }, true)
    expect(await receive("2")).toBe("handled")
    expect(db.leads).toHaveLength(0)
    const ctx = { store, conversation: c, handoffRequested: false, now }
    await saveQualificationAnswers(ctx, { contact_name: "Adi", reported_problem: "sering padam", requested_product: "baterai" })
    await saveQualificationAnswers(ctx, { location: "Denpasar" })
    expect(db.leads).toHaveLength(1)
    expect(await store.getQualification(c.id)).toMatchObject({ lead_id: db.leads[0].id, answers: {
      preferred_language: "Indonesian", customer_kind: "new", reported_problem: "sering padam", requested_product: "baterai", location: "Denpasar",
    } })
  })

  it("hands duplicate matches to staff without revealing records", async () => {
    const { receive, db } = await setup()
    expect(await receive("hi", { kind: "ambiguous" }, true)).toBe("handoff")
    expect(db.conversations[0].mode).toBe("human")
    expect(db.leads).toHaveLength(0)
  })

  it("accepts a WhatsApp image and rejects other download origins", async () => {
    const payload = JSON.parse(JSON.stringify(unknownTypes).replace("MEDIA_ID_PLACEHOLDER", "1234"))
    expect(parseWebhook(payload)[0]).toMatchObject({ mediaId: "1234" })
    const request = vi.fn().mockResolvedValueOnce(Response.json({ url: "https://lookaside.fbsbx.com/photo" }))
      .mockResolvedValueOnce(new Response(new Uint8Array([255, 216, 255, 200])))
      .mockResolvedValueOnce(Response.json({ url: "https://example.org/photo" }))
    expect(await downloadPhoto("1234", "token", request)).toContain("data:image/jpeg;base64,")
    await expect(downloadPhoto("1234", "token", request)).rejects.toThrow("Invalid WhatsApp")
    expect(request).toHaveBeenCalledTimes(3)
  })

  it.each(["udah ga ada", "udah, nggak ada lagi, makasih ya", "sudah cukup"])("closes on %s and suppresses any queued reminder", async body => {
    const { store, c, api, receive } = await setup()
    await store.saveQualification(c.id, null, { preferred_language: "Indonesian", _intake_step: "done" })
    expect(await receive(body)).toBe("handled")
    const [closing] = await store.listMessages(c.id, 1)
    await checkIn(store, api, { conversationId: c.id, replyId: closing.id }, now)
    expect(api.sendText).toHaveBeenCalledTimes(1)
    expect((await store.getQualification(c.id))?.answers).toMatchObject({ _closed: true })
  })

  it.each(["idle", "answered", "human", "expired"])("checks in once only when idle: %s", async state => {
    const { c, store, api, receive } = await setup()
    await store.saveQualification(c.id, null, { preferred_language: "Indonesian", _intake_step: "done" })
    const last = await store.insertMessage({ conversationId: c.id, direction: "outbound", senderType: "bot", body: "Boleh kirim foto?", status: "sent", waMessageId: "sent" })
    const job = { conversationId: c.id, replyId: last!.id }
    if (state === "human") await store.updateConversation(c.id, { mode: "human" })
    if (state === "answered") await store.insertMessage({ conversationId: c.id, direction: "inbound", senderType: "customer", body: "Hi", status: "received", waMessageId: "new" })
    const time = state === "expired" ? new Date("2026-11-12T02:00:00Z") : now
    await checkIn(store, api, job, time)
    await checkIn(store, api, job, time)
    expect(api.sendText).toHaveBeenCalledTimes(state === "idle" ? 1 : 0)
    if (state === "idle") {
      expect(api.sendText).toHaveBeenCalledWith(c.wa_id, "Ada lagi yang bisa saya bantu?")
      expect(await receive("ga ada")).toBe("handled")
      expect((await store.getQualification(c.id))?.answers).toMatchObject({ _closed: true })
      await receive("Halo")
      expect((await store.getQualification(c.id))?.answers).toMatchObject({ _intake_step: "language" })
    }
  })
})
