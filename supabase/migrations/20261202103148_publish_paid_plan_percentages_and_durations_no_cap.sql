-- Publish the agreed eight paid investment plan durations and target percentages.
-- The Free Plan remains unchanged. Percentage columns are unbounded NUMERIC
-- with a non-negative constraint, allowing plan percentages above 100.

begin;

alter table public.gforce_investment_plans
  drop constraint if exists gforce_investment_plans_percentage_check;
alter table public.gforce_investment_plans
  alter column percentage type numeric using percentage::numeric;
alter table public.gforce_investment_plans
  add constraint gforce_investment_plans_percentage_check check (percentage >= 0);

alter table public.user_investments
  drop constraint if exists user_investments_rate_check;
alter table public.user_investments
  alter column rate type numeric using rate::numeric;
alter table public.user_investments
  add constraint user_investments_rate_check check (rate >= 0);

update public.gforce_investment_plans as p
set
  duration_value = v.duration_days,
  duration_unit = 'days',
  percentage = v.profit_percent,
  percentage_label = 'target',
  updated_at = now()
from (values
  ('Starter'::text, 1::integer, 80::numeric),
  ('Growth'::text, 2::integer, 82::numeric),
  ('Advanced'::text, 3::integer, 86::numeric),
  ('Professional'::text, 4::integer, 89::numeric),
  ('Premium'::text, 5::integer, 92::numeric),
  ('Elite'::text, 6::integer, 95::numeric),
  ('Institutional'::text, 7::integer, 98::numeric),
  ('Private'::text, 8::integer, 102::numeric)
) as v(plan_name, duration_days, profit_percent)
where p.name = v.plan_name
  and p.id <> 'f0000000-0000-4000-8000-000000000001'::uuid;

commit;
