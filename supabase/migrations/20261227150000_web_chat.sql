-- Website chat uses the existing CRM conversations and messages. The public
-- browser receives a random bearer token; only its hash is stored here.
alter table public.ai_chat_settings
  add column website_enabled boolean not null default false;

create table public.web_chat_sessions (
  token_hash text primary key,
  conversation_id uuid not null unique references public.wa_conversations(id) on delete cascade,
  ip_hash text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days'),
  constraint web_chat_sessions_hash_check check (token_hash ~ '^[a-f0-9]{64}$')
);

create index web_chat_sessions_ip_created_idx on public.web_chat_sessions(ip_hash, created_at desc);
alter table public.web_chat_sessions enable row level security;
revoke all on public.web_chat_sessions from anon, authenticated;
grant all on public.web_chat_sessions to service_role;
