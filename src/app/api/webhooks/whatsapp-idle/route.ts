import { handleCallback } from "@vercel/queue"
import { createAdminClient } from "@/lib/whatsapp/admin-client"
import { createSupabaseStore } from "@/lib/whatsapp/supabase-store"
import { cloudApiFromEnv } from "@/lib/whatsapp/cloud-api"
import { checkIn, type IdleJob } from "@/lib/whatsapp/check-in"

const consume = handleCallback<IdleJob>(async job => {
  const db = createAdminClient()
  if (!db) throw new Error("CRM unavailable")
  const { data, error } = await db.from("ai_chat_settings").select("enabled").eq("id", 1).single()
  if (error) throw new Error("Cannot check auto chat")
  if (data.enabled) await checkIn(createSupabaseStore(db), cloudApiFromEnv(), job, new Date())
})

export function POST(request: Request) {
  return consume(request)
}
