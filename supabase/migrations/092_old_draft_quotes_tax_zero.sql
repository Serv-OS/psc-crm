-- 092 Old draft quotes made from a deal had 20% sales tax (PSC, 21 Dec 2026).
-- Sets those drafts to 0%: the lines, the quote totals and the payment stage amounts.
-- Only drafts at 20% with no invoices. Quote 1066 (already sent) is left alone.

begin;

create temp table fix_q on commit drop as
  select q.id, round(q.one_off_subtotal::numeric, 2) as total
    from quotes q
   where q.status = 'draft' and q.tax_rate = 20
     and not exists (select 1 from invoices i where i.quote_id = q.id);

update quote_line_items l set tax_rate = 0
  from fix_q f where l.quote_id = f.id;

update quotes q set tax_rate = 0, tax_amount = 0, one_off_total = q.one_off_subtotal, updated_at = now()
  from fix_q f where q.id = f.id;

-- Stage amounts follow the new total: each stage its percent, the last stage takes the
-- pennies left so they add up exactly.
with s as (
  select ps.id, ps.quote_id, f.total,
         round(f.total * ps.percent / 100, 2) as share,
         row_number() over (partition by ps.quote_id order by ps.sort desc) as from_end
    from payment_stages ps join fix_q f on f.id = ps.quote_id
   where ps.basis = 'percent' and ps.status = 'pending'
), t as (
  select quote_id, sum(share) filter (where from_end > 1) as others from s group by quote_id
)
update payment_stages ps
   set amount = case when s.from_end = 1 then s.total - coalesce(t.others, 0) else s.share end,
       updated_at = now()
  from s join t on t.quote_id = s.quote_id
 where ps.id = s.id;

-- Check: every fixed quote, its total and its stages added up.
select q.quote_number, q.tax_rate, q.one_off_total,
       (select sum(amount) from payment_stages s where s.quote_id = q.id) as stages_total
  from quotes q join fix_q f on f.id = q.id
 order by q.quote_number;

commit;
