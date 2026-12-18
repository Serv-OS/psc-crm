-- 091 Spam delete and block list (PSC, 18 Dec 2026, same as SEA SQL 092 + 093).
-- When a lead is deleted as spam, its email and phone go on this list. The website form
-- (forms-public) then quietly drops any later form from either, so it never reaches the CRM.
-- Emails are kept lower case; phones as their last 10 digits, so "+1 (650) 555-0100" and
-- "6505550100" match.

create table if not exists public.spam_blocks (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('email', 'phone')),
  value text not null,
  created_at timestamptz not null default now(),
  created_by uuid,
  unique (kind, value)
);
alter table public.spam_blocks enable row level security;
drop policy if exists spam_blocks_read on public.spam_blocks;
create policy spam_blocks_read on public.spam_blocks for select
  using (public.current_user_role() in ('editor', 'owner'));
drop policy if exists spam_blocks_write on public.spam_blocks;
create policy spam_blocks_write on public.spam_blocks for all
  using (public.current_user_role() in ('editor', 'owner'))
  with check (public.current_user_role() in ('editor', 'owner'));

create or replace function public.spam_norm_email(p text) returns text
language sql immutable as $$ select nullif(lower(trim(coalesce(p, ''))), '') $$;
create or replace function public.spam_norm_phone(p text) returns text
language sql immutable as $$
  select case when length(regexp_replace(coalesce(p, ''), '\D', '', 'g')) >= 7
              then right(regexp_replace(p, '\D', '', 'g'), 10) end $$;

-- Same as 092, plus: the contact's email and phone are blocked before anything is deleted.
create or replace function public.delete_spam_lead(p_lead_id uuid)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_contact uuid;
  v_location uuid;
  v_email text;
  v_phone text;
begin
  if coalesce(public.current_user_role(), '') not in ('editor', 'owner') then
    raise exception 'Not allowed';
  end if;

  select contact_id, location_id into v_contact, v_location from leads where id = p_lead_id;
  if not found then return; end if;

  if v_contact is not null then
    select spam_norm_email(email), spam_norm_phone(phone) into v_email, v_phone from contacts where id = v_contact;
    if v_email is not null then
      insert into spam_blocks (kind, value, created_by) values ('email', v_email, auth.uid()) on conflict do nothing;
    end if;
    if v_phone is not null then
      insert into spam_blocks (kind, value, created_by) values ('phone', v_phone, auth.uid()) on conflict do nothing;
    end if;
  end if;

  delete from form_submissions where created_lead_id = p_lead_id;
  delete from crm_activities where subject_type = 'lead' and subject_id = p_lead_id;
  delete from attachments where subject_type = 'lead' and subject_id = p_lead_id;
  delete from associations where (from_type = 'lead' and from_id = p_lead_id) or (to_type = 'lead' and to_id = p_lead_id);
  delete from stage_history where object_type = 'lead' and object_id = p_lead_id;
  delete from leads where id = p_lead_id;

  -- The form links the spam contact to the spam address. Drop that one link so the pair
  -- can go; any other link (a real job, a company) still keeps them.
  if v_contact is not null and v_location is not null then
    delete from associations
     where (from_type = 'contact' and from_id = v_contact and to_type = 'location' and to_id = v_location)
        or (from_type = 'location' and from_id = v_location and to_type = 'contact' and to_id = v_contact);
  end if;

  if v_contact is not null
     and not exists (select 1 from associations where (from_type = 'contact' and from_id = v_contact) or (to_type = 'contact' and to_id = v_contact)) then
    begin
      delete from form_submissions where created_contact_id = v_contact;
      delete from crm_activities where subject_type = 'contact' and subject_id = v_contact;
      delete from contacts where id = v_contact;
    exception when foreign_key_violation then null;
    end;
  end if;

  if v_location is not null
     and not exists (select 1 from associations where (from_type = 'location' and from_id = v_location) or (to_type = 'location' and to_id = v_location)) then
    begin
      delete from locations where id = v_location;
    exception when foreign_key_violation then null;
    end;
  end if;
end;
$$;

revoke all on function public.delete_spam_lead(uuid) from public, anon;
grant execute on function public.delete_spam_lead(uuid) to authenticated;
