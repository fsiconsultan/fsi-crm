-- Owner-managed numbers that can request the intake Flow again after their
-- first WhatsApp conversation. A successful invitation disarms the number.
create table public.wa_flow_test_numbers (
    wa_id text primary key check (wa_id ~ '^[0-9]{10,15}$'),
    armed boolean not null default true,
    last_sent_at timestamptz
);

alter table public.wa_flow_test_numbers enable row level security;
revoke all on public.wa_flow_test_numbers from anon;
grant select, insert, update, delete on public.wa_flow_test_numbers to authenticated;

create policy wa_flow_test_numbers_manage on public.wa_flow_test_numbers
    for all to authenticated
    using ((select private.can_manage_settings()))
    with check ((select private.can_manage_settings()));

-- The owner supplied this number for the first live test. It can be removed
-- from AI auto chat settings after testing.
insert into public.wa_flow_test_numbers (wa_id) values ('628117337379');
