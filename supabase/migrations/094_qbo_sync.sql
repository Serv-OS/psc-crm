-- 094: QuickBooks Online sync, slice 1 (CRM 0.10.0). Safe to run twice.
--
-- What it adds:
--   qbo_connection   the one QuickBooks company PSC is connected to (sealed tokens).
--                    Server only: no browser or CRM login can read it.
--   qbo_settings     accounts chosen, auto sync on/off, test mode, the pass lock.
--                    Server only (owners change it through the qbo-sync function).
--   qbo_links        every CRM record sent to QuickBooks: its QuickBooks id, what was
--                    sent (a hash, so a change is seen), test flag, errors and tries.
--                    Records with an error are the retry queue.
--   qbo_sync_log     one line per thing sent, refused, voided or cleaned up.
--   credit_notes, credit_note_lines   credit notes raised against an invoice.
--   quotes.job_number                 the job number, = the quote number once the
--                                     contract is signed, accepted or won.
--   invoice_payments                  one row per money event (a Stripe payment, a Mark paid),
--                                     with how it was paid; each becomes one QuickBooks Payment.
--   cron qbo-sync    every 15 minutes, a background pass (with a shared secret header).
-- Auto sync starts OFF: nothing is sent until an owner connects, checks Settings and switches it on.

-- ── QuickBooks connection (one company) ─────────────────────────────────────
create table if not exists public.qbo_connection (
  id                      int primary key default 1 check (id = 1),
  realm_id                text not null,
  environment             text not null check (environment in ('production', 'sandbox')),
  company_name            text,
  country                 text,
  home_currency           text,
  access_token_enc        text not null,
  refresh_token_enc       text not null,
  access_expires_at       timestamptz,
  refresh_expires_at      timestamptz,
  refresh_hard_expires_at timestamptz,
  scopes                  text,
  connected_by            uuid,
  connected_at            timestamptz not null default now(),
  last_error              text,
  last_error_at           timestamptz,
  updated_at              timestamptz not null default now()
);
alter table public.qbo_connection enable row level security;
revoke all on public.qbo_connection from anon, authenticated;

-- ── Settings ────────────────────────────────────────────────────────────────
create table if not exists public.qbo_settings (
  id                      int primary key default 1 check (id = 1),
  income_account_id       text,
  income_account_name     text,
  stripe_account_id       text,
  stripe_account_name     text,
  auto_sync               boolean not null default false,
  -- Starts ON: the first sends go to the live QuickBooks file as test records.
  test_mode               boolean not null default true,
  -- Invoices issued before this date are never sent (old history stays out).
  start_date              date not null default current_date,
  last_pass_at            timestamptz,
  last_pass_result        jsonb,
  pass_lock_until         timestamptz,
  -- The QuickBooks company the links belong to. Kept when disconnecting, so connecting a
  -- DIFFERENT company is refused while records are linked to this one.
  last_realm_id           text,
  last_environment        text,
  -- Goes up by one each time test records are deleted, so Intuit never answers a real send
  -- with the deleted test record it replaced (it is part of every create's request id).
  cleanup_gen             int not null default 0,
  updated_at              timestamptz not null default now()
);
insert into public.qbo_settings (id) values (1) on conflict (id) do nothing;
alter table public.qbo_settings enable row level security;
revoke all on public.qbo_settings from anon, authenticated;

-- ── Links: what each CRM record is in QuickBooks ────────────────────────────
-- crm_type: customer (contact id), job (quote id), item (lower case item name),
-- invoice, payment (invoice id), credit_note, credit_apply (credit note id).
create table if not exists public.qbo_links (
  id               uuid primary key default gen_random_uuid(),
  crm_type         text not null,
  crm_key          text not null,
  qbo_type         text not null,
  qbo_id           text,
  sync_token       text,
  sent_hash        text,
  test             boolean not null default false,
  state            text not null default 'ok' check (state in ('ok', 'error', 'voided', 'test_removed')),
  last_error       text,
  tries            int not null default 0,
  label            text,
  -- The QuickBooks company this id belongs to, and the CRM invoice a payment, credit note
  -- or credit apply hangs off (cleanup never deletes an invoice that has real children).
  realm_id         text,
  parent_key       text,
  last_synced_at   timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (crm_type, crm_key)
);
create index if not exists qbo_links_state_idx on public.qbo_links (state);
create index if not exists qbo_links_parent_idx on public.qbo_links (parent_key);
create index if not exists qbo_links_test_idx on public.qbo_links (test) where test;
alter table public.qbo_links enable row level security;
revoke all on public.qbo_links from anon, authenticated;

create table if not exists public.qbo_sync_log (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  kind       text not null,
  crm_type   text,
  crm_key    text,
  outcome    text not null check (outcome in ('ok', 'error', 'skipped', 'attention')),
  qbo_id     text,
  message    text,
  tid        text,
  by_user    uuid,
  -- 'attention' lines are things a person must do in QuickBooks; Done sets these.
  resolved_at timestamptz,
  resolved_by uuid
);
create index if not exists qbo_sync_log_attention_idx on public.qbo_sync_log (crm_key) where outcome = 'attention' and resolved_at is null;
create index if not exists qbo_sync_log_at_idx on public.qbo_sync_log (at desc);
alter table public.qbo_sync_log enable row level security;
revoke all on public.qbo_sync_log from anon, authenticated;

-- ── Credit notes ────────────────────────────────────────────────────────────
create sequence if not exists public.credit_note_number_seq start 1;

create table if not exists public.credit_notes (
  id             uuid primary key default gen_random_uuid(),
  credit_number  int not null default nextval('public.credit_note_number_seq') unique,
  invoice_id     uuid references public.invoices(id) on delete set null,
  contact_id     uuid references public.contacts(id) on delete set null,
  quote_id       uuid references public.quotes(id) on delete set null,
  issue_date     date not null default current_date,
  reason         text,
  subtotal       numeric not null default 0,
  total          numeric not null default 0,
  status         text not null default 'issued' check (status in ('issued', 'void')),
  created_by     uuid,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create table if not exists public.credit_note_lines (
  id              uuid primary key default gen_random_uuid(),
  credit_note_id  uuid not null references public.credit_notes(id) on delete cascade,
  name            text not null,
  description     text,
  qty             numeric not null default 1,
  unit_price      numeric not null default 0,
  sort            int not null default 0
);
create index if not exists credit_notes_invoice_idx on public.credit_notes (invoice_id);
create index if not exists credit_note_lines_note_idx on public.credit_note_lines (credit_note_id);

alter table public.credit_notes enable row level security;
alter table public.credit_note_lines enable row level security;
drop policy if exists credit_notes_read on public.credit_notes;
create policy credit_notes_read on public.credit_notes for select to authenticated using (true);
-- Credit notes are raised and voided, never deleted (a deleted one could not be followed to QuickBooks).
drop policy if exists credit_notes_write on public.credit_notes;
drop policy if exists credit_notes_insert on public.credit_notes;
create policy credit_notes_insert on public.credit_notes for insert to authenticated
  with check (public.current_user_role() = any (array['editor', 'owner']));
drop policy if exists credit_notes_update on public.credit_notes;
create policy credit_notes_update on public.credit_notes for update to authenticated
  using (public.current_user_role() = any (array['editor', 'owner']))
  with check (public.current_user_role() = any (array['editor', 'owner']));
drop policy if exists credit_note_lines_read on public.credit_note_lines;
create policy credit_note_lines_read on public.credit_note_lines for select to authenticated using (true);
drop policy if exists credit_note_lines_write on public.credit_note_lines;
drop policy if exists credit_note_lines_insert on public.credit_note_lines;
create policy credit_note_lines_insert on public.credit_note_lines for insert to authenticated
  with check (public.current_user_role() = any (array['editor', 'owner']));

-- ── Money received: one row per event ───────────────────────────────────────
-- Written by the Stripe webhook (method stripe, stripe_ref = the payment intent, so a repeat
-- event is refused) and by Mark paid (method other). Never updated or deleted by a login.
create table if not exists public.invoice_payments (
  id           uuid primary key default gen_random_uuid(),
  invoice_id   uuid references public.invoices(id) on delete set null,
  amount       numeric not null check (amount > 0),
  method       text not null check (method in ('stripe', 'other')),
  received_at  timestamptz not null default now(),
  stripe_ref   text unique,
  -- Money that came in after the invoice was already paid: never sent to QuickBooks as a
  -- payment; a "Needs a person" item asks for a refund or for it to be kept as credit.
  overpaid     boolean not null default false,
  note         text,
  created_by   uuid,
  created_at   timestamptz not null default now()
);
alter table public.invoice_payments add column if not exists overpaid boolean not null default false;
create index if not exists invoice_payments_invoice_idx on public.invoice_payments (invoice_id);
alter table public.invoice_payments enable row level security;
drop policy if exists invoice_payments_read on public.invoice_payments;
create policy invoice_payments_read on public.invoice_payments for select to authenticated using (true);
-- No login writes rows directly: the Stripe webhook (server) and invoice_mark_paid below do.
drop policy if exists invoice_payments_insert on public.invoice_payments;

-- Mark paid (money received outside Stripe), in one step: what is still owed (total less live
-- credit notes less money already in) becomes one payment row, and the invoice is marked paid.
-- Refused if the invoice is already paid, void or draft. Owners and editors only.
create or replace function public.invoice_mark_paid(p_invoice uuid, p_note text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  inv public.invoices%rowtype;
  v_credited numeric;
  v_due numeric;
begin
  if coalesce(public.current_user_role(), '') not in ('editor', 'owner') then
    raise exception 'Only owners and editors can mark invoices paid.';
  end if;
  select * into inv from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Invoice not found.'; end if;
  if inv.status = 'paid' then raise exception 'This invoice is already paid.'; end if;
  if inv.status in ('void', 'draft') then raise exception 'Send the invoice before marking it paid.'; end if;
  if inv.stage_id is not null and exists (select 1 from public.payment_stages where id = inv.stage_id and status = 'charging') then
    raise exception 'A card charge for this invoice is in progress. Wait a minute, then check before marking it paid.';
  end if;
  select coalesce(sum(total), 0) into v_credited from public.credit_notes where invoice_id = p_invoice and status <> 'void';
  v_due := greatest(0, round(coalesce(inv.total, 0) - v_credited - coalesce(inv.amount_paid, 0), 2));
  if v_due > 0 then
    insert into public.invoice_payments (invoice_id, amount, method, note, created_by)
    values (p_invoice, v_due, 'other', nullif(btrim(coalesce(p_note, '')), ''), auth.uid());
  end if;
  update public.invoices
     set status = 'paid', paid_at = now(), amount_paid = coalesce(amount_paid, 0) + v_due
   where id = p_invoice;
  if inv.stage_id is not null then
    update public.payment_stages set status = 'paid' where id = inv.stage_id;
  end if;
  return jsonb_build_object('ok', true, 'amount', v_due, 'credited', v_credited);
end $$;
revoke all on function public.invoice_mark_paid(uuid, text) from public, anon;
grant execute on function public.invoice_mark_paid(uuid, text) to authenticated;

-- Stripe money on an invoice, added under a row lock so two webhooks at once cannot lose one
-- (server only: the Stripe webhook). Paid once amount_paid plus live credit notes reaches the total.
create or replace function public.invoice_add_payment(p_invoice uuid, p_amount numeric)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  inv public.invoices%rowtype;
  v_credited numeric;
  v_paid numeric;
  v_full boolean;
begin
  select * into inv from public.invoices where id = p_invoice for update;
  if not found then return jsonb_build_object('ok', false, 'why', 'not_found'); end if;
  if inv.status = 'paid' then return jsonb_build_object('ok', false, 'why', 'already_paid'); end if;
  select coalesce(sum(total), 0) into v_credited from public.credit_notes where invoice_id = p_invoice and status <> 'void';
  v_paid := coalesce(inv.amount_paid, 0) + coalesce(p_amount, 0);
  v_full := v_paid + v_credited >= coalesce(inv.total, 0) - 0.01;
  update public.invoices
     set amount_paid = v_paid,
         status = case when v_full then 'paid' else status end,
         paid_at = case when v_full then now() else paid_at end
   where id = p_invoice;
  if v_full and inv.stage_id is not null then
    update public.payment_stages set status = 'paid' where id = inv.stage_id;
  end if;
  return jsonb_build_object('ok', true, 'amount_paid', v_paid, 'paid', v_full);
end $$;
revoke all on function public.invoice_add_payment(uuid, numeric) from public, anon, authenticated;
grant execute on function public.invoice_add_payment(uuid, numeric) to service_role;
grant usage on sequence public.credit_note_number_seq to authenticated;

drop trigger if exists trg_credit_notes_touch on public.credit_notes;
create trigger trg_credit_notes_touch before update on public.credit_notes
  for each row execute function public.touch_updated_at();

-- ── Job number on the contract ──────────────────────────────────────────────
alter table public.quotes add column if not exists job_number int;
create unique index if not exists quotes_job_number_key on public.quotes (job_number) where job_number is not null;

create or replace function public.set_quote_job_number() returns trigger
language plpgsql as $$
begin
  if new.job_number is null
     and (new.signed_at is not null or new.accepted_at is not null
          or new.status in ('signed', 'paid', 'won')) then
    new.job_number := new.quote_number;
  end if;
  return new;
end $$;

drop trigger if exists trg_quote_job_number on public.quotes;
create trigger trg_quote_job_number before insert or update on public.quotes
  for each row execute function public.set_quote_job_number();

-- Backfill with the quote triggers off, so old contracts keep their updated_at (and are not
-- mistaken for new ones) and nothing else on them is recalculated.
do $$
declare t text;
begin
  foreach t in array array['trg_quotes_touch', 'quote_recalc'] loop
    if exists (select 1 from pg_trigger where tgrelid = 'public.quotes'::regclass and tgname = t) then
      execute format('alter table public.quotes disable trigger %I', t);
    end if;
  end loop;
  update public.quotes set job_number = quote_number
   where job_number is null
     and (signed_at is not null or accepted_at is not null or status in ('signed', 'paid', 'won'));
  foreach t in array array['trg_quotes_touch', 'quote_recalc'] loop
    if exists (select 1 from pg_trigger where tgrelid = 'public.quotes'::regclass and tgname = t) then
      execute format('alter table public.quotes enable trigger %I', t);
    end if;
  end loop;
end $$;

-- ── Every 15 minutes: a background pass. qbo-sync is deployed --no-verify-jwt, so the
--    timer proves itself with a random secret kept in server_settings (never in this file).
insert into public.server_settings (key, value)
values ('qbo_cron_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$ begin perform cron.unschedule('qbo-sync'); exception when others then null; end $$;
select cron.schedule('qbo-sync', '*/15 * * * *', $c$
  SELECT net.http_post(
    url := 'https://xxazlzkhwraqfeqjzviz.supabase.co/functions/v1/qbo-sync',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (SELECT value FROM public.server_settings WHERE key = 'qbo_cron_secret')),
    body := '{"action":"cron"}'::jsonb, timeout_milliseconds := 150000);
$c$);

notify pgrst, 'reload schema';

-- Check: expect 4 server only tables with rls on, settings row 1, a job number on
-- every signed or won quote, and the timer.
select
  (select count(*) from pg_class where relname in ('qbo_connection', 'qbo_settings', 'qbo_links', 'qbo_sync_log') and relrowsecurity) as server_tables,
  has_table_privilege('authenticated', 'public.qbo_connection', 'select') as staff_can_read_tokens,
  (select count(*) from public.qbo_settings) as settings_rows,
  (select count(*) from public.quotes where job_number is not null) as jobs_numbered,
  (select auto_sync from public.qbo_settings where id = 1) as auto_sync_on,
  (select count(*) from public.server_settings where key = 'qbo_cron_secret') as cron_secret,
  (select count(*) from cron.job where jobname = 'qbo-sync') as timer;

-- ROLLBACK
--   select cron.unschedule('qbo-sync');
--   drop trigger trg_quote_job_number on public.quotes; drop function public.set_quote_job_number();
--   alter table public.quotes drop column job_number;
--   delete from public.server_settings where key = 'qbo_cron_secret';
--   drop function public.invoice_mark_paid(uuid, text), public.invoice_add_payment(uuid, numeric);
--   drop table public.invoice_payments, public.credit_note_lines, public.credit_notes, public.qbo_sync_log, public.qbo_links, public.qbo_settings, public.qbo_connection;
--   drop sequence public.credit_note_number_seq;
