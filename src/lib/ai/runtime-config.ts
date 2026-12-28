import type { SupabaseClient } from "@supabase/supabase-js"
import type { Database, Tables } from "@/lib/supabase/database.types"
import { loadWebsiteKnowledge, type WebsiteKnowledge } from "./website-knowledge"

export type RuntimeAiConfig = {
  settings: Tables<"ai_chat_settings">
  triggers: Array<Pick<Tables<"ai_chat_trigger_rules">, "id" | "name" | "trigger_description" | "target_status">>
  notes: Array<Pick<Tables<"ai_knowledge_sources">, "title" | "body" | "kind" | "status">>
  website: WebsiteKnowledge[]
}

// Read current owner settings for each AI run, so CRM edits take effect without a redeploy.
export async function loadAiRuntimeConfig(db: SupabaseClient<Database>): Promise<RuntimeAiConfig | null> {
  const [settings, triggers, notes, website] = await Promise.all([
    db.from("ai_chat_settings").select("*").eq("id", 1).maybeSingle(),
    db.from("ai_chat_trigger_rules").select("id, name, trigger_description, target_status").eq("enabled", true).order("sort_order"),
    db.from("ai_knowledge_sources").select("title, body, kind, status").not("body", "is", null).order("created_at", { ascending: false }).limit(100),
    loadWebsiteKnowledge(),
  ])
  if (settings.error || triggers.error || notes.error || !settings.data) {
    console.error("Could not load AI runtime settings", settings.error ?? triggers.error ?? notes.error)
    return null
  }
  return { settings: settings.data, triggers: triggers.data ?? [], notes: (notes.data ?? []).filter((note) => note.kind === "note" || (note.kind === "file" && note.status === "indexed")), website }
}
