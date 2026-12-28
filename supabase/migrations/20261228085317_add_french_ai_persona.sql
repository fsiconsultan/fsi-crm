alter table public.ai_chat_settings
    drop constraint ai_chat_settings_language_check;

alter table public.ai_chat_settings
    add constraint ai_chat_settings_language_check
    check (language_mode = any (array['auto', 'en', 'id', 'fr'])),
    add column greeting_fr text,
    add column handover_message_fr text;

update public.ai_chat_settings
set greeting_fr = 'Bonjour, ici French Solar Industry. Comment pouvons-nous vous aider avec votre projet solaire ?',
    handover_message_fr = 'Un membre de l''équipe FSI vous répondra ici prochainement.'
where id = 1;
