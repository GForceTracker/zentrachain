
-- Free plan daily profit and referral-bonus bucket separation.
ALTER TABLE public.user_investments
 ADD COLUMN IF NOT EXISTS accrued_profit numeric(20,8) NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS last_accrual_at timestamptz;

ALTER TABLE public.gforce_investment_plans DROP CONSTRAINT IF EXISTS gforce_investment_plans_min_amount_check;
UPDATE public.gforce_investment_plans
SET min_amount=6,max_amount=6,percentage=0.06,duration_value=1,duration_unit='days',
    percentage_label='daily',
    description='Includes a $6 promotional investment credit. Accrues at a flat 0.06% daily with no expiry. Profit is released to Available Funds in minimum-withdrawal increments.',
    tagline='Start with a $6 investment credit',badge_label='FREE',sort_order=0,is_active=true,updated_at=now()
WHERE id='f0000000-0000-4000-8000-000000000001'::uuid;
ALTER TABLE public.gforce_investment_plans ADD CONSTRAINT gforce_investment_plans_min_amount_check
 CHECK (
  (id='f0000000-0000-4000-8000-000000000001'::uuid AND min_amount=6 AND max_amount=6 AND percentage=0.06)
  OR (id<>'f0000000-0000-4000-8000-000000000001'::uuid AND min_amount>0)
 );

DO $upgrade$
DECLARE v_row record; v_ledger_id uuid;
BEGIN
 FOR v_row IN
  SELECT id,user_id,starts_at,created_at FROM public.user_investments
  WHERE plan_id='f0000000-0000-4000-8000-000000000001'::uuid
    AND amount=0 AND ledger_entry_id IS NULL FOR UPDATE
 LOOP
  INSERT INTO public.ledger_entries(user_id,amount,entry_type,description,reference_type,reference_id,created_by)
  VALUES(v_row.user_id,6,'adjustment','Free plan $6 investment credit','free_plan_investment_credit',v_row.id,v_row.user_id)
  RETURNING id INTO v_ledger_id;
  UPDATE public.user_investments
  SET ledger_entry_id=v_ledger_id,amount=6,rate=0.06,status='active',
      starts_at=coalesce(starts_at,created_at,now()),ends_at=NULL,
      note='Free plan investment credit — $6 at 0.06% daily, no expiry',
      accrued_profit=0,last_accrual_at=coalesce(starts_at,created_at,now())
  WHERE id=v_row.id;
 END LOOP;
END;
$upgrade$;

CREATE OR REPLACE FUNCTION public.claim_gforce_free_plan()
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
 v_uid uuid:=auth.uid(); v_plan public.gforce_investment_plans%rowtype;
 v_ledger_id uuid; v_investment_id uuid;
BEGIN
 IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in to claim the Free plan.'; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_uid::text,0));
 SELECT * INTO v_plan FROM public.gforce_investment_plans
 WHERE id='f0000000-0000-4000-8000-000000000001'::uuid AND is_active=true FOR UPDATE;
 IF NOT FOUND OR v_plan.min_amount<>6 OR v_plan.max_amount<>6 OR v_plan.percentage<>0.06 THEN
  RAISE EXCEPTION 'The Free plan is currently unavailable.';
 END IF;
 IF EXISTS(SELECT 1 FROM public.user_investments WHERE user_id=v_uid AND plan_id=v_plan.id) THEN
  RAISE EXCEPTION 'You have already claimed the Free plan.';
 END IF;
 INSERT INTO public.ledger_entries(user_id,amount,entry_type,description,reference_type,created_by)
 VALUES(v_uid,6,'adjustment','Free plan $6 investment credit','free_plan_investment_credit',v_uid)
 RETURNING id INTO v_ledger_id;
 INSERT INTO public.user_investments(
  user_id,ledger_entry_id,plan_id,amount,rate,status,starts_at,ends_at,note,accrued_profit,last_accrual_at
 ) VALUES(
  v_uid,v_ledger_id,v_plan.id,6,0.06,'active',now(),NULL,
  'Free plan investment credit — $6 at 0.06% daily, no expiry',0,now()
 ) RETURNING id INTO v_investment_id;
 UPDATE public.ledger_entries SET reference_id=v_investment_id WHERE id=v_ledger_id;
 INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
 VALUES(v_uid,'free_plan_claimed','user_investment',v_investment_id,
  pg_catalog.jsonb_build_object('plan_id',v_plan.id,'plan_name',v_plan.name,'investment_credit',6,
   'daily_rate_percent',0.06,'no_expiry',true,'investment_balance_credit',true,'ledger_entry_id',v_ledger_id));
 RETURN v_investment_id;
END;
$function$;
REVOKE ALL ON FUNCTION public.claim_gforce_free_plan() FROM PUBLIC,anon;
GRANT EXECUTE ON FUNCTION public.claim_gforce_free_plan() TO authenticated;

CREATE OR REPLACE FUNCTION private.zc_available_funds(p_user_id uuid)
 RETURNS numeric
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with ledger_totals as (
    select
      coalesce(sum(le.amount) filter (where le.entry_type <> 'bonus'), 0)::numeric(20,8) as ledger_balance,
      coalesce(sum(le.amount) filter (
        where le.entry_type in ('deposit','deposit_credit')
      ), 0)::numeric(20,8) as deposit_gross,
      coalesce(sum(le.amount) filter (
        where le.reference_type = 'admin_deposit_debit'
      ), 0)::numeric(20,8) as deposit_debits
    from public.ledger_entries le
    where le.user_id = p_user_id
  ),
  reserved_totals as (
    select coalesce(sum(w.amount), 0)::numeric(20,8) as reserved
    from public.withdrawal_requests w
    where w.user_id = p_user_id
      and w.status in ('pending','under_review','approved')
  ),
  legacy_locked as (
    select coalesce(sum(ui.amount), 0)::numeric(20,8) as locked
    from public.user_investments ui
    left join public.ledger_entries le
      on le.id = ui.ledger_entry_id
     and le.user_id = p_user_id
    where ui.user_id = p_user_id
      and ui.status = 'active'
      and (ui.ends_at is null or ui.ends_at > now())
      and not coalesce(le.amount < 0, false)
  ),
  legacy_deposit_locked as (
    select coalesce(sum(ui.amount), 0)::numeric(20,8) as locked
    from public.user_investments ui
    join public.ledger_entries le
      on le.id = ui.ledger_entry_id
     and le.user_id = p_user_id
    where ui.user_id = p_user_id
      and ui.status = 'active'
      and (ui.ends_at is null or ui.ends_at > now())
      and le.entry_type in ('deposit','deposit_credit')
      and le.amount > 0
  ),
  deposit_plan_spent as (
    select coalesce(sum(ui.amount), 0)::numeric(20,8) as spent
    from public.user_investments ui
    join public.ledger_entries le
      on le.id = ui.ledger_entry_id
     and le.user_id = p_user_id
    where ui.user_id = p_user_id
      and ui.status <> 'cancelled'
      and le.amount < 0
      and le.reference_type in ('plan_purchase_deposit','plan_purchase')
  ),
  calculated as (
    select
      greatest(0, l.ledger_balance - r.reserved - k.locked)::numeric(20,8) as spendable,
      greatest(
        0,
        l.deposit_gross + l.deposit_debits - dl.locked - ds.spent
      )::numeric(20,8) as raw_deposit_balance
    from ledger_totals l
    cross join reserved_totals r
    cross join legacy_locked k
    cross join legacy_deposit_locked dl
    cross join deposit_plan_spent ds
  )
  select greatest(0, spendable - least(spendable, raw_deposit_balance))::numeric(20,8)
  from calculated;
$function$;

CREATE OR REPLACE FUNCTION public.admin_adjust_user_ledger(p_user_id uuid, p_amount numeric, p_entry_type text, p_note text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_uid uuid := auth.uid();
  v_id uuid;
  v_bucket text := lower(coalesce(nullif(btrim(p_entry_type), ''), 'available'));
  v_amount numeric(20,8);
  v_balance numeric(20,8);
  v_reserved numeric(20,8);
  v_locked numeric(20,8);
  v_total_spendable numeric(20,8);
  v_deposit_gross numeric(20,8);
  v_deposit_debits numeric(20,8);
  v_legacy_deposit_locked numeric(20,8);
  v_deposit_plan_spent numeric(20,8);
  v_deposit_balance numeric(20,8);
  v_available_balance numeric(20,8);
  v_bonus_balance numeric(20,8);
  v_ledger_type text;
  v_reference_type text;
  v_description text;
begin
  if not (select private.is_admin()) then raise exception 'Administrator access required'; end if;
  if p_user_id is null then raise exception 'Choose the member'; end if;
  if p_amount is null then raise exception 'Enter an amount'; end if;
  v_amount := round(p_amount, 2);
  if v_amount = 0 then raise exception 'Amount must be at least 0.01'; end if;
  if v_bucket = 'adjustment' then v_bucket := 'available'; end if;
  if v_bucket not in ('deposit','available','bonus') then
    raise exception 'Choose Deposit Balance or Available Funds';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  select coalesce(sum(le.amount),0) into v_balance
  from public.ledger_entries le where le.user_id=p_user_id and le.entry_type <> 'bonus';
  select coalesce(sum(w.amount),0) into v_reserved
  from public.withdrawal_requests w
  where w.user_id=p_user_id and w.status in ('pending','under_review','approved');
  select coalesce(sum(ui.amount),0) into v_locked
  from public.user_investments ui
  left join public.ledger_entries le on le.id=ui.ledger_entry_id and le.user_id=p_user_id
  where ui.user_id=p_user_id and ui.status='active'
    and (ui.ends_at is null or ui.ends_at>now())
    and not coalesce(le.amount<0,false);
  v_total_spendable := greatest(0,v_balance-v_reserved-v_locked);

  select coalesce(sum(le.amount),0) into v_deposit_gross
  from public.ledger_entries le
  where le.user_id=p_user_id and le.entry_type in ('deposit','deposit_credit');
  select coalesce(sum(le.amount),0) into v_deposit_debits
  from public.ledger_entries le
  where le.user_id=p_user_id and le.reference_type='admin_deposit_debit';
  select coalesce(sum(ui.amount),0) into v_legacy_deposit_locked
  from public.user_investments ui
  join public.ledger_entries le on le.id=ui.ledger_entry_id and le.user_id=p_user_id
  where ui.user_id=p_user_id and ui.status='active'
    and (ui.ends_at is null or ui.ends_at>now())
    and le.entry_type in ('deposit','deposit_credit') and le.amount>0;
  select coalesce(sum(ui.amount),0) into v_deposit_plan_spent
  from public.user_investments ui
  join public.ledger_entries le on le.id=ui.ledger_entry_id and le.user_id=p_user_id
  where ui.user_id=p_user_id and ui.status<>'cancelled'
    and le.amount<0 and le.reference_type in ('plan_purchase_deposit','plan_purchase');

  v_deposit_balance := greatest(0,v_deposit_gross+v_deposit_debits-v_legacy_deposit_locked-v_deposit_plan_spent);
  v_deposit_balance := least(v_deposit_balance,v_total_spendable);
  v_available_balance := greatest(0,v_total_spendable-v_deposit_balance);

  select coalesce(sum(le.amount),0) into v_bonus_balance
  from public.ledger_entries le where le.user_id=p_user_id and le.entry_type='bonus';

  if v_bucket='deposit' and v_amount<0 and abs(v_amount)>v_deposit_balance then
    raise exception 'The member has only % in Deposit Balance',round(v_deposit_balance,2);
  elsif v_bucket='available' and v_amount<0 and abs(v_amount)>v_available_balance then
    raise exception 'The member has only % in Available Funds',round(v_available_balance,2);
  elsif v_bucket='bonus' and v_amount<0 and abs(v_amount)>greatest(0,v_bonus_balance) then
    raise exception 'The member has only % in Bonus Balance',round(greatest(0,v_bonus_balance),2);
  end if;

  if v_bucket='deposit' and v_amount>0 then
    v_ledger_type:='deposit_credit'; v_reference_type:='admin_deposit_credit'; v_description:='Deposit balance credited';
  elsif v_bucket='deposit' then
    v_ledger_type:='adjustment'; v_reference_type:='admin_deposit_debit'; v_description:='Deposit balance adjusted';
  elsif v_bucket='available' and v_amount>0 then
    v_ledger_type:='adjustment'; v_reference_type:='admin_available_credit'; v_description:='Available funds credited';
  elsif v_bucket='available' then
    v_ledger_type:='adjustment'; v_reference_type:='admin_available_debit'; v_description:='Available funds adjusted';
  elsif v_amount>0 then
    v_ledger_type:='bonus'; v_reference_type:='admin_bonus_credit'; v_description:='Bonus balance credited';
  else
    v_ledger_type:='bonus'; v_reference_type:='admin_bonus_debit'; v_description:='Bonus balance adjusted';
  end if;

  insert into public.ledger_entries(user_id,amount,entry_type,description,reference_type,reference_id,created_by)
  values(p_user_id,v_amount,v_ledger_type,v_description,v_reference_type,p_user_id,v_uid)
  returning id into v_id;

  insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
  values(v_uid,'balance_adjusted','ledger_entry',v_id,
         jsonb_build_object('user_id',p_user_id,'amount',v_amount,'bucket',v_bucket,'note',p_note));
  return v_id;
end;
$function$;

CREATE OR REPLACE FUNCTION public.purchase_gforce_plan_from_balance(p_plan_id uuid, p_amount numeric, p_funding_source text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_plan public.gforce_investment_plans%rowtype;
  v_source text := lower(coalesce(nullif(btrim(p_funding_source),''),''));
  v_balance numeric(20,8);
  v_reserved numeric(20,8);
  v_locked numeric(20,8);
  v_total_spendable numeric(20,8);
  v_deposit_gross numeric(20,8);
  v_deposit_debits numeric(20,8);
  v_legacy_deposit_locked numeric(20,8);
  v_deposit_plan_spent numeric(20,8);
  v_deposit_balance numeric(20,8);
  v_available_balance numeric(20,8);
  v_amount numeric(20,8);
  v_led uuid;
  v_inv uuid;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Authentication required'; END IF;
  IF v_source NOT IN ('deposit','available') THEN RAISE EXCEPTION 'Choose Deposit Balance or Available Funds'; END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_uid::text,0));

  SELECT * INTO v_plan
    FROM public.gforce_investment_plans
    WHERE id=p_plan_id
    FOR UPDATE;

  IF NOT FOUND OR v_plan.is_active=false THEN
    RAISE EXCEPTION 'This plan is not available';
  END IF;

  IF v_plan.id='f0000000-0000-4000-8000-000000000001'::uuid THEN
    RAISE EXCEPTION 'The Free plan does not require a balance purchase. Claim it from the Trading Plans page.';
  END IF;

  v_amount := round(p_amount,8);
  IF v_amount IS NULL OR v_amount<=0
     OR v_amount<v_plan.min_amount OR v_amount>v_plan.max_amount THEN
    RAISE EXCEPTION 'Amount must be between % and % USD',v_plan.min_amount,v_plan.max_amount;
  END IF;

  PERFORM public.zc_settle_gforce_investments();

  SELECT coalesce(sum(le.amount),0) INTO v_balance
    FROM public.ledger_entries le WHERE le.user_id=v_uid AND le.entry_type <> 'bonus';

  SELECT coalesce(sum(w.amount),0) INTO v_reserved
    FROM public.withdrawal_requests w
    WHERE w.user_id=v_uid AND w.status IN ('pending','under_review','approved');

  SELECT coalesce(sum(ui.amount),0) INTO v_locked
    FROM public.user_investments ui
    LEFT JOIN public.ledger_entries le ON le.id=ui.ledger_entry_id AND le.user_id=v_uid
    WHERE ui.user_id=v_uid AND ui.status='active'
      AND (ui.ends_at IS NULL OR ui.ends_at>now())
      AND NOT coalesce(le.amount<0,false);

  v_total_spendable := greatest(0,v_balance-v_reserved-v_locked);

  SELECT coalesce(sum(le.amount),0) INTO v_deposit_gross
    FROM public.ledger_entries le
    WHERE le.user_id=v_uid AND le.entry_type IN ('deposit','deposit_credit');

  SELECT coalesce(sum(le.amount),0) INTO v_deposit_debits
    FROM public.ledger_entries le
    WHERE le.user_id=v_uid AND le.reference_type='admin_deposit_debit';

  SELECT coalesce(sum(ui.amount),0) INTO v_legacy_deposit_locked
    FROM public.user_investments ui
    JOIN public.ledger_entries le ON le.id=ui.ledger_entry_id AND le.user_id=v_uid
    WHERE ui.user_id=v_uid AND ui.status='active'
      AND (ui.ends_at IS NULL OR ui.ends_at>now())
      AND le.entry_type IN ('deposit','deposit_credit') AND le.amount>0;

  SELECT coalesce(sum(ui.amount),0) INTO v_deposit_plan_spent
    FROM public.user_investments ui
    JOIN public.ledger_entries le ON le.id=ui.ledger_entry_id AND le.user_id=v_uid
    WHERE ui.user_id=v_uid AND ui.status<>'cancelled'
      AND le.amount<0 AND le.reference_type IN ('plan_purchase_deposit','plan_purchase');

  v_deposit_balance := greatest(0,v_deposit_gross+v_deposit_debits-v_legacy_deposit_locked-v_deposit_plan_spent);
  v_deposit_balance := least(v_deposit_balance,v_total_spendable);
  v_available_balance := greatest(0,v_total_spendable-v_deposit_balance);

  IF v_source='deposit' AND v_amount>v_deposit_balance THEN
    RAISE EXCEPTION 'Not enough Deposit Balance. Available: % USD',round(v_deposit_balance,2);
  ELSIF v_source='available' AND v_amount>v_available_balance THEN
    RAISE EXCEPTION 'Not enough Available Funds. Available: % USD',round(v_available_balance,2);
  END IF;

  INSERT INTO public.ledger_entries(user_id,amount,entry_type,description,reference_type,created_by)
  VALUES(v_uid,-v_amount,'investment','Plan purchase: '||v_plan.name,
         CASE WHEN v_source='deposit' THEN 'plan_purchase_deposit' ELSE 'plan_purchase_available' END,v_uid)
  RETURNING id INTO v_led;

  INSERT INTO public.user_investments(user_id,ledger_entry_id,plan_id,amount,rate,status,starts_at,ends_at,note)
  VALUES(
    v_uid,v_led,v_plan.id,v_amount,v_plan.percentage,'active',now(),
    CASE WHEN lower(v_plan.duration_unit)='hours'
      THEN now()+(v_plan.duration_value||' hours')::interval
      ELSE now()+(v_plan.duration_value||' days')::interval END,
    'Plan purchase: '||v_plan.name
  )
  RETURNING id INTO v_inv;

  UPDATE public.ledger_entries SET reference_id=v_inv WHERE id=v_led;

  INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
  VALUES(v_uid,'plan_purchased','user_investment',v_inv,
         jsonb_build_object('plan_id',p_plan_id,'plan_name',v_plan.name,'amount',v_amount,
                            'rate',v_plan.percentage,'funding_source',v_source));
  RETURN v_inv;
END;
$function$;


CREATE OR REPLACE FUNCTION private.zc_sweep_bonus_for_user(p_user_id uuid)
RETURNS numeric(20,8) LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE v_minimum numeric(20,8); v_bonus numeric(20,8); v_release numeric(20,8);
BEGIN
 IF p_user_id IS NULL THEN RETURN 0; END IF;
 PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id::text,0));
 SELECT numeric_value INTO v_minimum FROM public.site_settings WHERE setting_key='minimum_withdrawal_usd';
 IF v_minimum IS NULL OR v_minimum<=0 THEN RETURN 0; END IF;
 SELECT coalesce(sum(le.amount),0)::numeric(20,8) INTO v_bonus
 FROM public.ledger_entries le WHERE le.user_id=p_user_id AND le.entry_type='bonus';
 v_release:=round(floor((greatest(0,v_bonus)+0.000000005)/v_minimum)*v_minimum,8);
 IF v_release<v_minimum THEN RETURN 0; END IF;
 INSERT INTO public.ledger_entries(user_id,amount,entry_type,description,reference_type,reference_id,created_by)
 VALUES(p_user_id,-v_release,'bonus','Bonus balance moved to Available Funds at the minimum-withdrawal threshold',
  'bonus_threshold_transfer_debit',p_user_id,p_user_id);
 INSERT INTO public.ledger_entries(user_id,amount,entry_type,description,reference_type,reference_id,created_by)
 VALUES(p_user_id,v_release,'adjustment','Referral bonus transferred from Bonus Balance to Available Funds',
  'bonus_threshold_transfer_credit',p_user_id,p_user_id);
 INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
 VALUES(p_user_id,'bonus_moved_to_available','profile',p_user_id::text,
  pg_catalog.jsonb_build_object('amount',v_release,'minimum_withdrawal',v_minimum,
   'source_bucket','bonus','destination_bucket','available'));
 RETURN v_release;
END;
$function$;
REVOKE ALL ON FUNCTION private.zc_sweep_bonus_for_user(uuid) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION private.zc_bonus_credit_threshold_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
BEGIN
 IF NEW.entry_type='bonus' AND NEW.amount>0 THEN
  PERFORM private.zc_sweep_bonus_for_user(NEW.user_id);
 END IF;
 RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION private.zc_bonus_credit_threshold_trigger() FROM PUBLIC,anon,authenticated;
DROP TRIGGER IF EXISTS zc_bonus_threshold_sweep_trigger ON public.ledger_entries;
CREATE TRIGGER zc_bonus_threshold_sweep_trigger
AFTER INSERT ON public.ledger_entries FOR EACH ROW
WHEN (NEW.entry_type='bonus' AND NEW.amount>0)
EXECUTE FUNCTION private.zc_bonus_credit_threshold_trigger();

CREATE OR REPLACE FUNCTION private.zc_process_free_plan_rewards()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=''
AS $function$
DECLARE
 v_minimum numeric(20,8); v_row record; v_user_id uuid; v_last_accrual timestamptz;
 v_days integer; v_accrued numeric(20,8); v_release numeric(20,8); v_processed integer:=0;
BEGIN
 SELECT numeric_value INTO v_minimum FROM public.site_settings WHERE setting_key='minimum_withdrawal_usd';
 IF v_minimum IS NULL OR v_minimum<=0 THEN RETURN 0; END IF;
 FOR v_row IN
  SELECT ui.id,ui.user_id FROM public.user_investments ui
  WHERE ui.plan_id='f0000000-0000-4000-8000-000000000001'::uuid
   AND ui.status='active' AND ui.ends_at IS NULL ORDER BY ui.user_id
 LOOP
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_row.user_id::text,0));
  SELECT * INTO v_row FROM public.user_investments ui WHERE ui.id=v_row.id FOR UPDATE;
  v_last_accrual:=coalesce(v_row.last_accrual_at,v_row.starts_at,v_row.created_at,now());
  v_days:=greatest(0,floor(extract(epoch FROM(clock_timestamp()-v_last_accrual))/86400)::integer);
  IF v_days>0 THEN
   v_accrued:=round(coalesce(v_row.accrued_profit,0)
    +(greatest(0,coalesce(v_row.amount,0))*greatest(0,coalesce(v_row.rate,0))/100.0)*v_days,8);
   v_release:=round(floor((v_accrued+0.000000005)/v_minimum)*v_minimum,8);
   UPDATE public.user_investments SET accrued_profit=greatest(0,v_accrued-v_release),
    last_accrual_at=v_last_accrual+(v_days*interval '1 day') WHERE id=v_row.id;
   IF v_release>=v_minimum THEN
    INSERT INTO public.ledger_entries(user_id,amount,entry_type,description,reference_type,reference_id,created_by)
    VALUES(v_row.user_id,v_release,'plan_maturity','Free plan daily profit moved to Available Funds',
     'free_plan_profit_release',v_row.id,v_row.user_id);
    INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(v_row.user_id,'free_plan_profit_released','user_investment',v_row.id,
     pg_catalog.jsonb_build_object('amount',v_release,'minimum_withdrawal',v_minimum,
      'daily_rate_percent',v_row.rate,'investment_principal',v_row.amount,'days_accrued',v_days));
   END IF;
   v_processed:=v_processed+1;
  ELSIF v_row.last_accrual_at IS NULL THEN
   UPDATE public.user_investments SET last_accrual_at=v_last_accrual WHERE id=v_row.id;
  END IF;
 END LOOP;
 FOR v_user_id IN
  SELECT le.user_id FROM public.ledger_entries le WHERE le.entry_type='bonus'
  GROUP BY le.user_id HAVING sum(le.amount)>=v_minimum
 LOOP
  PERFORM private.zc_sweep_bonus_for_user(v_user_id);
 END LOOP;
 RETURN v_processed;
END;
$function$;
REVOKE ALL ON FUNCTION private.zc_process_free_plan_rewards() FROM PUBLIC,anon,authenticated;

DO $schedule$
DECLARE v_job_id bigint;
BEGIN
 FOR v_job_id IN SELECT jobid FROM cron.job WHERE jobname='zc-free-plan-reward-sweep' LOOP
  PERFORM cron.unschedule(v_job_id);
 END LOOP;
 PERFORM cron.schedule('zc-free-plan-reward-sweep','*/5 * * * *','SELECT private.zc_process_free_plan_rewards();');
END;
$schedule$;
