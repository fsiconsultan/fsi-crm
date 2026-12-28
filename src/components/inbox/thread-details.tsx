"use client"

import { useState } from "react"
import Link from "next/link"
import { cleanAnswers } from "@/lib/ai/qualification"
import { formatPhone } from "@/lib/phone"
import type { ThreadData } from "@/lib/whatsapp/inbox"
import type { AutomationEvent } from "@/lib/whatsapp/types"
import { Chip } from "./chips"
import { QualificationPanel } from "./qualification-panel"
import { CandidateNotice, OpenEvents } from "./thread-notices"

function Detail({ label, value }: { label: string; value: string | null | undefined }) {
  return <div className="min-w-0"><dt className="text-xs text-muted">{label}</dt><dd className="break-words text-sm text-ink">{value || "Not provided yet"}</dd></div>
}

export function ThreadDetails({ data, events }: { data: ThreadData; events: AutomationEvent[] }) {
  const [tab, setTab] = useState<"profile" | "qualification">("profile")
  const { conversation, candidates, customerLead } = data
  const answers = cleanAnswers(data.qualification?.answers)
  const needsReview = candidates.length > 0 || events.length > 0
  const customerKind = answers.customer_kind ?? conversation.customerKind
  const tabs = [
    { id: "profile" as const, label: "Profile" },
    { id: "qualification" as const, label: "Qualification" },
  ]

  return (
    <details open className="shrink-0 border-y border-line">
      <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-4 text-[13px] font-medium text-ink focus-visible:-outline-offset-2 md:px-6">
        Customer details
        {needsReview ? <Chip tone="warning">Needs review</Chip> : null}
      </summary>
      <div className="max-h-[32dvh] overflow-y-auto border-t border-line px-4 pb-4 md:max-h-[40dvh] md:px-6">
        <div role="tablist" aria-label="Customer details" className="sticky top-0 z-10 mb-3 flex gap-2 border-b border-line bg-surface py-2">
          {tabs.map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`min-h-10 rounded-[var(--radius-control)] px-3 text-sm font-medium ${tab === item.id ? "bg-ink text-white" : "text-muted hover:text-ink"}`}>
              {item.label}
            </button>
          ))}
        </div>
        {tab === "profile" ? (
          <div role="tabpanel" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-base font-semibold text-ink">{answers.contact_name ?? customerLead?.customer_name ?? conversation.profile_name ?? "Unnamed customer"}</p>
              {customerKind ? <Chip>{customerKind === "new" ? "New customer" : "Existing customer"}</Chip> : <Chip>Unclassified</Chip>}
              <Chip>{conversation.source === "website" ? "Website" : "WhatsApp"}</Chip>
            </div>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
              <Detail label="WhatsApp" value={conversation.source === "website" ? null : formatPhone(conversation.wa_id)} />
              <Detail label="Email" value={answers.contact_email ?? customerLead?.email} />
              <Detail label="Language" value={answers.preferred_language} />
              <Detail label="Project need" value={answers.project_need} />
              <Detail label="Location" value={answers.location ?? customerLead?.location} />
              <Detail label="CRM status" value={customerLead?.status} />
            </dl>
            {customerLead ? <Link href={`/customers/${customerLead.id}`} className="w-fit text-sm font-medium text-ink underline underline-offset-4">Open full customer record #{customerLead.id}</Link> : <p className="text-xs text-muted">CRM customer record will appear when the intake is complete.</p>}
            <CandidateNotice conversationId={conversation.id} candidates={candidates} />
            <OpenEvents events={events} />
          </div>
        ) : (
          <div role="tabpanel"><QualificationPanel qualification={data.qualification} /></div>
        )}
      </div>
    </details>
  )
}
