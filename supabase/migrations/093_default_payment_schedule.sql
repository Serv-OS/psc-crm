-- 093 Default payment schedule (PSC, Peter 21 Dec 2026).
-- 1. A stage can be the Balance: whatever is left after the other stages.
-- 2. The default schedule for new staged quotes lives in quote_config.default_stages and is
--    changed in Pricing > Payment schedule. Starts as:
--    Deposit due on acceptance $1,000 / Upon materials delivered 50% /
--    Wrap and trim inspection 30% / Upon final inspection, final balance.
-- Quotes already saved keep their own stages.

alter table public.payment_stages drop constraint if exists payment_stages_basis_check;
alter table public.payment_stages add constraint payment_stages_basis_check
  check (basis in ('percent', 'fixed', 'balance'));

alter table public.quote_config add column if not exists default_stages jsonb;

update public.quote_config
   set default_stages = '[
     {"name": "Deposit due on acceptance", "basis": "fixed", "value": 1000},
     {"name": "Upon materials delivered", "basis": "percent", "value": 50},
     {"name": "Wrap and trim inspection", "basis": "percent", "value": 30},
     {"name": "Upon final inspection, final balance", "basis": "balance", "value": null}
   ]'::jsonb
 where id = 1 and default_stages is null;

notify pgrst, 'reload schema';

select id, jsonb_array_length(default_stages) as stages,
       (select pg_get_constraintdef(oid) from pg_constraint where conname = 'payment_stages_basis_check') as basis_rule
  from public.quote_config;
