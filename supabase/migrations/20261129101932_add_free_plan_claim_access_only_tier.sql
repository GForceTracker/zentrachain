-- Free is a one-time access-only tier. A claim creates no ledger movement.
ALTER TABLE public.gforce_investment_plans
  DROP CONSTRAINT IF EXISTS gforce_investment_plans_min_amount_check;
ALTER TABLE public.gforce_investment_plans
  ADD CONSTRAINT gforce_investment_plans_min_amount_check
  CHECK (
    (id = 'f0000000-0000-4000-8000-000000000001'::uuid AND min_amount = 0 AND max_amount = 0 AND percentage = 0)
    OR
    (id <> 'f0000000-0000-4000-8000-000000000001'::uuid AND min_amount > 0)
  );

ALTER TABLE public.user_investments
  DROP CONSTRAINT IF EXISTS user_investments_amount_check;
ALTER TABLE public.user_investments
  ADD CONSTRAINT user_investments_amount_check
  CHECK (
    amount > 0
    OR (amount = 0 AND plan_id = 'f0000000-0000-4000-8000-000000000001'::uuid AND ledger_entry_id IS NULL AND rate = 0)
  );

CREATE UNIQUE INDEX IF NOT EXISTS user_investments_free_plan_once_per_user_idx
  ON public.user_investments (user_id)
  WHERE plan_id = 'f0000000-0000-4000-8000-000000000001'::uuid;

INSERT INTO public.gforce_investment_plans (
  id, name, description, min_amount, max_amount, duration_value, duration_unit,
  percentage, percentage_label, is_active, sort_order, tagline, badge_label,
  logo_url, logo_color_mode
)
VALUES (
  'f0000000-0000-4000-8000-000000000001'::uuid, 'Free',
  'No deposit is required. This access-only plan does not provide investment returns or earnings.',
  0, 0, 30, 'days', 0, 'target', true, 0,
  'Start with no deposit', 'FREE', NULL, 'original'
)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  min_amount = 0,
  max_amount = 0,
  duration_value = 30,
  duration_unit = 'days',
  percentage = 0,
  percentage_label = 'target',
  is_active = true,
  sort_order = 0,
  tagline = EXCLUDED.tagline,
  badge_label = 'FREE',
  updated_at = now();

CREATE OR REPLACE FUNCTION public.claim_gforce_free_plan()
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_plan public.gforce_investment_plans%rowtype;
  v_investment_id uuid;
  v_ends_at timestamptz;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in to claim the Free plan.'; END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_uid::text,0));
  SELECT * INTO v_plan FROM public.gforce_investment_plans
    WHERE id = 'f0000000-0000-4000-8000-000000000001'::uuid AND is_active = true FOR UPDATE;
  IF NOT FOUND OR v_plan.min_amount <> 0 OR v_plan.max_amount <> 0 OR v_plan.percentage <> 0 THEN
    RAISE EXCEPTION 'The Free plan is currently unavailable.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.user_investments WHERE user_id = v_uid AND plan_id = v_plan.id
  ) THEN
    RAISE EXCEPTION 'You have already claimed the Free plan.';
  END IF;
  v_ends_at := CASE
    WHEN lower(v_plan.duration_unit) = 'hours'
      THEN now() + pg_catalog.make_interval(hours => v_plan.duration_value)
    ELSE now() + pg_catalog.make_interval(days => v_plan.duration_value)
  END;
  INSERT INTO public.user_investments (
    user_id, ledger_entry_id, plan_id, amount, rate, status, starts_at, ends_at, note
  )
  VALUES (
    v_uid, NULL, v_plan.id, 0, 0, 'active', now(), v_ends_at,
    'Free plan access — no deposit required'
  )
  RETURNING id INTO v_investment_id;
  INSERT INTO public.audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES (
    v_uid, 'free_plan_claimed', 'user_investment', v_investment_id,
    pg_catalog.jsonb_build_object(
      'plan_id', v_plan.id, 'plan_name', v_plan.name, 'amount', 0, 'rate', 0,
      'duration_value', v_plan.duration_value, 'duration_unit', v_plan.duration_unit,
      'ledger_entry_created', false
    )
  );
  RETURN v_investment_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_gforce_free_plan() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_gforce_free_plan() TO authenticated;

CREATE OR REPLACE FUNCTION public.purchase_gforce_plan_from_balance(
  p_plan_id uuid, p_amount numeric, p_funding_source text
)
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
  SELECT * INTO v_plan FROM public.gforce_investment_plans WHERE id=p_plan_id FOR UPDATE;
  IF NOT FOUND OR v_plan.is_active=false THEN RAISE EXCEPTION 'This plan is not available'; END IF;
  IF v_plan.id='f0000000-0000-4000-8000-000000000001'::uuid THEN
    RAISE EXCEPTION 'The Free plan does not require a balance purchase. Claim it from the Trading Plans page.';
  END IF;
  v_amount := round(p_amount,8);
  IF v_amount IS NULL OR v_amount<=0 OR v_amount<v_plan.min_amount OR v_amount>v_plan.max_amount THEN
    RAISE EXCEPTION 'Amount must be between % and % USD',v_plan.min_amount,v_plan.max_amount;
  END IF;
  PERFORM public.zc_settle_gforce_investments();
  SELECT coalesce(sum(le.amount),0) INTO v_balance FROM public.ledger_entries le WHERE le.user_id=v_uid;
  SELECT coalesce(sum(w.amount),0) INTO v_reserved FROM public.withdrawal_requests w
    WHERE w.user_id=v_uid AND w.status IN ('pending','under_review','approved');
  SELECT coalesce(sum(ui.amount),0) INTO v_locked FROM public.user_investments ui
    LEFT JOIN public.ledger_entries le ON le.id=ui.ledger_entry_id AND le.user_id=v_uid
    WHERE ui.user_id=v_uid AND ui.status='active'
      AND (ui.ends_at IS NULL OR ui.ends_at>now())
      AND NOT coalesce(le.amount<0,false);
  v_total_spendable := greatest(0,v_balance-v_reserved-v_locked);
  SELECT coalesce(sum(le.amount),0) INTO v_deposit_gross FROM public.ledger_entries le
    WHERE le.user_id=v_uid AND le.entry_type IN ('deposit','deposit_credit');
  SELECT coalesce(sum(le.amount),0) INTO v_deposit_debits FROM public.ledger_entries le
    WHERE le.user_id=v_uid AND le.reference_type='admin_deposit_debit';
  SELECT coalesce(sum(ui.amount),0) INTO v_legacy_deposit_locked FROM public.user_investments ui
    JOIN public.ledger_entries le ON le.id=ui.ledger_entry_id AND le.user_id=v_uid
    WHERE ui.user_id=v_uid AND ui.status='active'
      AND (ui.ends_at IS NULL OR ui.ends_at>now())
      AND le.entry_type IN ('deposit','deposit_credit') AND le.amount>0;
  SELECT coalesce(sum(ui.amount),0) INTO v_deposit_plan_spent FROM public.user_investments ui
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
  VALUES(v_uid,v_led,v_plan.id,v_amount,v_plan.percentage,'active',now(),
    CASE WHEN lower(v_plan.duration_unit)='hours'
      THEN now()+(v_plan.duration_value||' hours')::interval
      ELSE now()+(v_plan.duration_value||' days')::interval END,
    'Plan purchase: '||v_plan.name)
  RETURNING id INTO v_inv;
  UPDATE public.ledger_entries SET reference_id=v_inv WHERE id=v_led;
  INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
  VALUES(v_uid,'plan_purchased','user_investment',v_inv,
    jsonb_build_object('plan_id',p_plan_id,'plan_name',v_plan.name,'amount',v_amount,
      'rate',v_plan.percentage,'funding_source',v_source));
  RETURN v_inv;
END;
$function$;

REVOKE ALL ON FUNCTION public.purchase_gforce_plan_from_balance(uuid,numeric,text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.purchase_gforce_plan_from_balance(uuid,numeric,text) TO authenticated;

CREATE OR REPLACE FUNCTION public.start_gforce_plan_deposit(p_plan_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_uid uuid := auth.uid();
  v_plan public.gforce_investment_plans%rowtype;
  v_intent_id uuid;
BEGIN
  IF v_uid IS NULL THEN RAISE EXCEPTION 'Sign in to continue'; END IF;
  SELECT * INTO v_plan FROM public.gforce_investment_plans
    WHERE id=p_plan_id AND is_active=true;
  IF NOT FOUND THEN RAISE EXCEPTION 'This plan is not available'; END IF;
  IF v_plan.id='f0000000-0000-4000-8000-000000000001'::uuid THEN
    RAISE EXCEPTION 'The Free plan is claimed directly and does not need a deposit.';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_uid::text,0));
  SELECT id INTO v_intent_id FROM public.plan_deposit_intents
    WHERE user_id=v_uid AND status='pending' FOR UPDATE;
  IF v_intent_id IS NULL THEN
    INSERT INTO public.plan_deposit_intents(user_id,plan_id,status,outcome,created_at,expires_at,consumed_at)
    VALUES(v_uid,v_plan.id,'pending',null,now(),now()+interval '24 hours',null)
    RETURNING id INTO v_intent_id;
  ELSE
    UPDATE public.plan_deposit_intents SET plan_id=v_plan.id,outcome=null,created_at=now(),
      expires_at=now()+interval '24 hours',consumed_at=null WHERE id=v_intent_id;
  END IF;
  RETURN v_intent_id;
END;
$function$;

REVOKE ALL ON FUNCTION public.start_gforce_plan_deposit(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.start_gforce_plan_deposit(uuid) TO authenticated;
