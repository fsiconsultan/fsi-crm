import { describe, expect, it } from "vitest"
import { ingestEvents } from "./ingest"
import { handleChatIntake } from "./chat-intake"
import type { CloudApi } from "./cloud-api"
import { createMemoryStore } from "./testing/memory-store"

const NOW = new Date("2026-11-12T01:00:00Z")

function setup() {
  const db = createMemoryStore()
  const sent: Array<{ type: "text" | "buttons"; body: string; buttons?: Array<{ id: string; title: string }> }> = []
  const api: CloudApi = {
    async sendText(_to, body) { sent.push({ type: "text", body }); return { ok: true, waMessageId: `wamid.${sent.length}` } },
    async sendTemplate() { throw new Error("Not used") },
    async sendButtons(_to, body, buttons) { sent.push({ type: "buttons", body, buttons }); return { ok: true, waMessageId: `wamid.${sent.length}` } },
  }
  return { db, api, sent }
}

describe("WhatsApp chat intake", () => {
  it.each([
    ["language", "FSI-6K-SPL", true],
    ["name", "FSI jual panel merek apa", false],
    ["email", "Halo, berapa berat inverter FSI-6K-SPL?", false],
    ["location", "What is the battery voltage?", false],
    ["done", "Spesifikasi CBE2000 Pro", false],
  ])("lets a tester leave %s for catalogue questions and restart with Halo", async (step, question, start) => {
    const { db, api, sent } = setup()
    const { store } = db
    const c = await store.createConversation({ waId: "628117337379", profileName: "Avi", phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await store.updateConversation(c.id, { last_inbound_at: NOW.toISOString() })
    await store.saveQualification(c.id, null, { _intake_step: step, contact_name: "Old" })
    const send = (body: string, start = false) => handleChatIntake({
      store, api, start, now: NOW, isTestNumber: async () => true,
      pending: { conversationId: c.id, messageId: crypto.randomUUID(), body },
    })
    expect(await send(question, start)).toBe("catalogue")
    expect(await send("dan beratnya")).toBe("catalogue")
    expect(sent).toHaveLength(0)
    expect((await store.getQualification(c.id))?.answers).not.toHaveProperty("contact_name")
    expect(await send("halo")).toBe("handled")
    expect(sent[0].body).toContain("Choose a language")
    await send("3")
    expect(sent[1].body).toBe("What is your full name?")
    await send("Avi Test")
    expect(sent[2].buttons?.[0].id).toBe("fsi_skip_email")
  })

  it.each([
    [7199, "Bali", "property"],
    [7200, "Bali", "language"],
    [26 * 3600, "halo", "language"],
    [30, "Hi!", "language"],
  ] as const)("handles a reply after %i seconds: %s", async (seconds, body, expected) => {
    const { db, api, sent } = setup()
    const { store } = db
    const conversation = await store.createConversation({ waId: "628117337379", profileName: null, phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await store.updateConversation(conversation.id, { last_inbound_at: new Date(NOW.getTime() - seconds * 1000).toISOString() })
    await store.saveQualification(conversation.id, null, {
      _intake_step: "location", preferred_language: "English", project_need: "Hi",
      contact_name: "Avi", email_skipped: "yes", customer_kind: "existing",
    })
    const [pending] = await ingestEvents(store, [{
      kind: "message", waMessageId: "wamid.return", from: conversation.wa_id, profileName: null,
      phoneNumberId: "phone", messageType: "text", timestamp: NOW.toISOString(), body,
    }], NOW)
    expect(await handleChatIntake({ store, api, pending, start: false, now: NOW })).toBe("handled")
    const saved = (await store.getQualification(conversation.id))?.answers
    expect(saved).toMatchObject({ _intake_step: expected, email_skipped: "yes" })
    if (expected === "language") {
      expect(sent[0].body).toContain("Español")
      expect(saved).not.toHaveProperty("location")
      expect(saved).not.toHaveProperty("project_need")
      await handleChatIntake({ store, api, pending: { ...pending, sessionExpired: false, body: "2" }, start: false, now: NOW })
      expect(sent[1].body).toContain("Apa kebutuhan")
    } else {
      expect(saved).toMatchObject({ location: "Bali" })
    }
  })

  it("asks every contact question on each test restart, including after completion or skipping email", async () => {
    const { db, api, sent } = setup()
    const { store } = db
    const conversation = await store.createConversation({ waId: "628117337379", profileName: "Avi", phoneNumberId: "phone", leadId: 42, assignedSalesId: null })
    await store.updateConversation(conversation.id, { last_inbound_at: NOW.toISOString() })
    await store.saveQualification(conversation.id, 42, {
      _intake_step: "done", contact_name: "Avi", contact_email: "old@example.com", customer_kind: "existing",
    })
    const send = (body: string, start = false, sessionExpired = false) => handleChatIntake({
      store, api, start, now: NOW, isTestNumber: async () => true,
      pending: { conversationId: conversation.id, messageId: crypto.randomUUID(), body, sessionExpired },
    })
    for (const trigger of ["Hi", "armed", "expired", "Halo"]) {
      await send(trigger, trigger === "armed", trigger === "expired")
      expect(sent.at(-1)?.body).toContain("Choose a language")
      await send("3")
      expect(sent.at(-1)?.body).toBe("What is your full name?")
      await send("Avi Test")
      expect(sent.at(-1)?.buttons?.[0].id).toBe("fsi_skip_email")
      await send(trigger === "armed" ? "new@example.com" : "Skip")
      expect(sent.at(-1)?.buttons?.[0].id).toBe("fsi_kind_new")
      await send("New customer")
      expect(sent.at(-1)?.body).toContain("What do you need help with")
      expect(await send("Saya butuh panel untuk rumah")).toBe("handled")
      expect(sent.at(-1)?.body).toContain("Which city")
    }
  })

  it("starts with a language menu and saves each answer through to a CRM lead", async () => {
    const { db, api, sent } = setup()
    const conversation = await db.store.createConversation({ waId: "628117337379", profileName: "Avi", phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await db.store.updateConversation(conversation.id, { last_inbound_at: NOW.toISOString() })
    let serial = 0
    const step = (body: string, choiceId?: string, start = false) => handleChatIntake({
      store: db.store, api, pending: { conversationId: conversation.id, messageId: `msg-${++serial}`, body, choiceId },
      start, now: NOW,
    })

    expect(await step("Hello", undefined, true)).toBe("handled")
    expect(sent[0].body.split("\n").slice(1)).toEqual(["1. Français", "2. Bahasa Indonesia", "3. English", "4. Español", "5. 中文（简体）"])
    expect(await step("English", "fsi_lang_en")).toBe("handled")
    expect(sent.at(-1)?.body).toBe("What is your full name?")
    expect(await step("Avi Test")).toBe("handled")
    expect(sent.at(-1)?.body).toContain("email address")
    expect(await step("AVI@example.com")).toBe("handled")
    expect(await step("New customer", "fsi_kind_new")).toBe("handled")
    expect(await step("Solar panels for my villa")).toBe("handled")
    expect(await step("Ubud, Bali")).toBe("handled")
    expect(await step("Villa")).toBe("handled")
    expect(await step("Rp 4,000,000")).toBe("handled")
    expect(await step("70%", "fsi_save_70")).toBe("handled")
    expect(await step("Three-phase")).toBe("handled")
    expect(await step("Yes", "fsi_battery_yes")).toBe("handled")
    expect(await step("Next month")).toBe("complete")

    const saved = await db.store.getQualification(conversation.id)
    expect(saved?.answers).toMatchObject({
      _intake_step: "done", preferred_language: "English", contact_name: "Avi Test",
      contact_email: "avi@example.com", customer_kind: "new", project_need: "Solar panels for my villa",
      location: "Ubud, Bali", property_type: "Villa", monthly_pln_bill_idr: "Rp 4,000,000",
      expected_savings: "70%", electrical_connection: "Three-phase", battery_backup: "yes",
      installation_timeline: "Next month",
    })
    expect(db.conversations[0].lead_id).toBeTruthy()
    expect(db.leads[0].customer_name).toBe("Avi Test")
    expect(await step("I have one more question")).toBe("continue")
  })

  it("stops asking when a salesperson takes over", async () => {
    const { db, api, sent } = setup()
    const conversation = await db.store.createConversation({ waId: "628117337379", profileName: null, phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await db.store.updateConversation(conversation.id, { last_inbound_at: NOW.toISOString(), mode: "human" })
    expect(await handleChatIntake({ store: db.store, api, pending: { conversationId: conversation.id, messageId: "msg", body: "Hello" }, start: true, now: NOW })).toBe("continue")
    expect(sent).toHaveLength(0)
  })

  it.each([
    ["1", "French", "Non merci", "Pas de souci"],
    ["2", "Indonesian", "ga mau kasih email", "Tidak apa-apa"],
    ["3", "English", "WhatsApp only", "No problem"],
    ["Español", "Spanish", "Omitir", "Claro"],
    ["5", "Chinese", "跳过", "没关系"],
  ])("continues without email in %s", async (selection, language, refusal, acknowledgement) => {
    const { db, api, sent } = setup()
    const conversation = await db.store.createConversation({ waId: "628117337379", profileName: null, phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await db.store.updateConversation(conversation.id, { last_inbound_at: NOW.toISOString() })
    const input = (body: string, choiceId?: string, start = false) => handleChatIntake({
      store: db.store, api, pending: { conversationId: conversation.id, messageId: crypto.randomUUID(), body, choiceId }, start, now: NOW,
    })
    await input("Hi", undefined, true)
    await input(selection)
    await input("Avi")
    expect(sent.at(-1)?.buttons?.[0].id).toBe("fsi_skip_email")
    await input(refusal, selection === "5" ? "fsi_skip_email" : undefined)
    expect(sent.at(-1)?.body).toContain(acknowledgement)
    expect(sent.at(-1)?.buttons?.[0].id).toBe("fsi_kind_new")
    const answers = (await db.store.getQualification(conversation.id))?.answers
    expect(answers).toMatchObject({ preferred_language: language, email_skipped: "yes", _intake_step: "kind" })
    expect(answers).not.toHaveProperty("contact_email")
    const count = sent.length
    expect(await input("How much does installation cost?")).toBe("continue")
    expect(sent).toHaveLength(count)
  })

  it("uses French for the chat questions and stores the chosen language", async () => {
    const { db, api, sent } = setup()
    const conversation = await db.store.createConversation({ waId: "628117337379", profileName: null, phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await db.store.updateConversation(conversation.id, { last_inbound_at: NOW.toISOString() })
    const input = (body: string, choiceId?: string, start = false) => handleChatIntake({
      store: db.store, api, pending: { conversationId: conversation.id, messageId: crypto.randomUUID(), body, choiceId }, start, now: NOW,
    })
    expect(await input("Bonjour", undefined, true)).toBe("handled")
    expect(await input("Français", "fsi_lang_fr")).toBe("handled")
    expect(sent.at(-1)?.body).toBe("Quel est votre nom complet ?")
    expect(await input("Camille Martin")).toBe("handled")
    expect(sent.at(-1)?.body).toContain("adresse e-mail")
    expect((await db.store.getQualification(conversation.id))?.answers).toMatchObject({ preferred_language: "French", contact_name: "Camille Martin" })
  })

  it("hands a chat to staff when the customer asks for a person", async () => {
    const { db, api, sent } = setup()
    const conversation = await db.store.createConversation({ waId: "628117337379", profileName: null, phoneNumberId: "phone", leadId: null, assignedSalesId: null })
    await db.store.updateConversation(conversation.id, { last_inbound_at: NOW.toISOString() })
    const pending = { conversationId: conversation.id, messageId: "msg", body: "Hello" }
    expect(await handleChatIntake({ store: db.store, api, pending, start: true, now: NOW })).toBe("handled")
    expect(await handleChatIntake({ store: db.store, api, pending: { ...pending, body: "human" }, start: false, now: NOW })).toBe("handoff")
    expect(db.conversations[0].mode).toBe("human")
    expect(sent.at(-1)?.body).toContain("Tim FSI")
  })
})
