-- 095: QuickBooks sync, slice 2 (CRM 0.11.0): job costs back, Stripe payouts. Safe to run twice.
--
-- What it adds:
--   qbo_job_costs    one row per QuickBooks bill, expense or vendor credit line put on a job.
--                    Written only by the qbo-sync function. Owners and editors can read it.
--   stripe_payouts   each Stripe payout the CRM has looked at: what is in it and whether its
--                    QuickBooks deposit is made. Written only by qbo-sync. Owners and editors read it.
--   qbo_settings     the bank account Stripe pays into, the Stripe fees account, and where the
--                    costs feed got to.

create table if not exists public.qbo_job_costs (
  id           uuid primary key default gen_random_uuid(),
  qbo_type     text not null check (qbo_type in ('Purchase', 'Bill', 'VendorCredit')),
  qbo_txn_id   text not null,
  line_id      text not null,
  quote_id     uuid not null references public.quotes(id) on delete cascade,
  txn_date     date,
  doc_number   text,
  vendor       text,
  account      text,
  description  text,
  amount       numeric not null,
  updated_at   timestamptz not null default now(),
  unique (qbo_type, qbo_txn_id, line_id)
);
create index if not exists qbo_job_costs_quote_idx on public.qbo_job_costs (quote_id);
alter table public.qbo_job_costs enable row level security;
revoke insert, update, delete on public.qbo_job_costs from anon, authenticated;
drop policy if exists qbo_job_costs_read on public.qbo_job_costs;
create policy qbo_job_costs_read on public.qbo_job_costs for select to authenticated
  using (public.current_user_role() = any (array['owner', 'editor']));

create table if not exists public.stripe_payouts (
  id            text primary key,              -- Stripe's po_...
  arrival_date  date,
  amount        numeric not null default 0,    -- paid to the bank
  gross         numeric not null default 0,    -- card payments in it
  fees          numeric not null default 0,
  payments      int not null default 0,
  -- by_hand: a person recorded this payout in QuickBooks (pressed Done): the CRM never touches it again.
  state         text not null default 'waiting' check (state in ('waiting', 'attention', 'done', 'by_hand')),
  message       text,
  qbo_id        text,                          -- the QuickBooks Deposit
  test          boolean not null default false,
  lines         jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists stripe_payouts_arrival_idx on public.stripe_payouts (arrival_date desc);
alter table public.stripe_payouts enable row level security;
revoke insert, update, delete on public.stripe_payouts from anon, authenticated;
drop policy if exists stripe_payouts_read on public.stripe_payouts;
create policy stripe_payouts_read on public.stripe_payouts for select to authenticated
  using (public.current_user_role() = any (array['owner', 'editor']));

alter table public.qbo_settings add column if not exists bank_account_id   text;
alter table public.qbo_settings add column if not exists bank_account_name text;
alter table public.qbo_settings add column if not exists fee_account_id    text;
alter table public.qbo_settings add column if not exists fee_account_name  text;
alter table public.qbo_settings add column if not exists costs_since       timestamptz;
alter table public.qbo_settings add column if not exists costs_full_at     timestamptz;

-- Checks (all should be true):
select
  (select count(*) from pg_tables where schemaname = 'public' and tablename in ('qbo_job_costs', 'stripe_payouts')) = 2 as tables_made,
  (select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'qbo_settings'
     and column_name in ('bank_account_id', 'fee_account_id', 'costs_since', 'costs_full_at')) = 4 as settings_columns,
  not has_table_privilege('authenticated', 'public.qbo_job_costs', 'insert') as costs_server_only,
  not has_table_privilege('authenticated', 'public.stripe_payouts', 'insert') as payouts_server_only;
