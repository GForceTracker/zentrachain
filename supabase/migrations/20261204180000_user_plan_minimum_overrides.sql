-- Per-member minimum deposit overrides for individual investment plans.
-- The plan's configured min_amount remains the default for every other member.
CREATE TABLE IF NOT EXISTS public.user_plan_minimums (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  plan_id uuid NOT NULL REFERENCES public.gforce_investment_plans(id) ON DELETE CASCADE,
  minimum_amount numeric(20,8) NOT NULL CHECK (minimum_amount > 0),
  created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, plan_id)
);

CREATE INDEX IF NOT EXISTS user_plan_minimums_plan_id_idx
  ON public.user_plan_minimums(plan_id);

ALTER TABLE public.user_plan_minimums ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.user_plan_minimums FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.user_plan_minimums TO authenticated;

DROP POLICY IF EXISTS "Members read their own plan minimums or admins read all"
  ON public.user_plan_minimums;
CREATE POLICY "Members read their own plan minimums or admins read all"
  ON public.user_plan_minimums
  FOR SELECT TO authenticated
  USING (
    (SELECT auth.uid()) = user_id
    OR (SELECT private.is_admin())
  );

CREATE OR REPLACE FUNCTION public.admin_set_user_plan_minimum(
  p_user_id uuid,
  p_plan_id uuid,
  p_minimum_amount numeric
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_admin_id uuid := auth.uid();
  v_plan public.gforce_investment_plans%rowtype;
  v_minimum numeric(20,8);
BEGIN
  IF v_admin_id IS NULL OR NOT (SELECT private.is_admin()) THEN
    RAISE EXCEPTION 'Administrator access required';
  END IF;
  IF p_user_id IS NULL OR p_plan_id IS NULL THEN
    RAISE EXCEPTION 'Choose a member and a plan';
  END IF;
  IF p_minimum_amount IS NULL OR p_minimum_amount <= 0 THEN
    RAISE EXCEPTION 'The custom minimum must be greater than zero';
  END IF;

  SELECT * INTO v_plan
  FROM public.gforce_investment_plans
  WHERE id = p_plan_id AND is_active = true;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Choose an active plan';
  END IF;
  IF v_plan.id = 'f0000000-0000-4000-8000-000000000001'::uuid THEN
    RAISE EXCEPTION 'The Free plan does not have a deposit minimum';
  END IF;

  v_minimum := round(p_minimum_amount,8);
  IF v_minimum > v_plan.max_amount THEN
    RAISE EXCEPTION 'The custom minimum cannot be higher than the plan maximum (% USD)',v_plan.max_amount;
  END IF;

  INSERT INTO public.user_plan_minimums(user_id,plan_id,minimum_amount,created_by,updated_at)
  VALUES(p_user_id,p_plan_id,v_minimum,v_admin_id,now())
  ON CONFLICT(user_id,plan_id) DO UPDATE
    SET minimum_amount=EXCLUDED.minimum_amount,
        created_by=EXCLUDED.created_by,
        updated_at=now();

  INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
  VALUES(
    v_admin_id,
    'user_plan_minimum_set',
    'user_plan_minimum',
    p_user_id::text || ':' || p_plan_id::text,
    jsonb_build_object(
      'user_id',p_user_id,
      'plan_id',p_plan_id,
      'plan_name',v_plan.name,
      'minimum_amount',v_minimum,
      'general_minimum',v_plan.min_amount
    )
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_set_user_plan_minimum(uuid,uuid,numeric)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_user_plan_minimum(uuid,uuid,numeric)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.admin_clear_user_plan_minimum(
  p_user_id uuid,
  p_plan_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_admin_id uuid := auth.uid();
  v_old_minimum numeric(20,8);
  v_plan_name text;
BEGIN
  IF v_admin_id IS NULL OR NOT (SELECT private.is_admin()) THEN
    RAISE EXCEPTION 'Administrator access required';
  END IF;
  IF p_user_id IS NULL OR p_plan_id IS NULL THEN
    RAISE EXCEPTION 'Choose a member and a plan';
  END IF;

  SELECT minimum_amount INTO v_old_minimum
  FROM public.user_plan_minimums
  WHERE user_id=p_user_id AND plan_id=p_plan_id;

  SELECT name INTO v_plan_name
  FROM public.gforce_investment_plans
  WHERE id=p_plan_id;

  DELETE FROM public.user_plan_minimums
  WHERE user_id=p_user_id AND plan_id=p_plan_id;

  IF FOUND THEN
    INSERT INTO public.audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(
      v_admin_id,
      'user_plan_minimum_cleared',
      'user_plan_minimum',
      p_user_id::text || ':' || p_plan_id::text,
      jsonb_build_object(
        'user_id',p_user_id,
        'plan_id',p_plan_id,
        'plan_name',v_plan_name,
        'previous_minimum',v_old_minimum
      )
    );
  END IF;
END;
$function$;

REVOKE ALL ON FUNCTION public.admin_clear_user_plan_minimum(uuid,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_clear_user_plan_minimum(uuid,uuid)
  TO authenticated;

-- Enforce the effective (member-specific or general) minimum in the actual
-- balance purchase path. All other balance, plan, and ledger behaviour stays intact.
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
  v_minimum_amount numeric(20,8);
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
  SELECT coalesce(
    (SELECT upm.minimum_amount FROM public.user_plan_minimums upm
      WHERE upm.user_id=v_uid AND upm.plan_id=v_plan.id),
    v_plan.min_amount
  ) INTO v_minimum_amount;
  v_amount := round(p_amount,8);
  IF v_amount IS NULL OR v_amount<=0 OR v_amount<v_minimum_amount OR v_amount>v_plan.max_amount THEN
    RAISE EXCEPTION 'Amount must be between % and % USD',v_minimum_amount,v_plan.max_amount;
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

REVOKE ALL ON FUNCTION public.purchase_gforce_plan_from_balance(uuid,numeric,text)
  FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.purchase_gforce_plan_from_balance(uuid,numeric,text)
  TO authenticated;

-- The verified-deposit auto-purchase path uses the same member-specific rule.
create or replace function private.zc_apply_plan_deposit_intent(
  p_user_id uuid,p_deposit_request_id uuid,p_intent_id uuid,p_amount numeric,p_actor_id uuid
)
returns jsonb language plpgsql security definer set search_path=''
as $function$
declare
  v_intent public.plan_deposit_intents%rowtype;
  v_plan public.gforce_investment_plans%rowtype;
  v_auto_status text:='not_requested';
  v_note text:='No plan-linked deposit purchase was requested.';
  v_investment_ledger_id uuid;
  v_investment_id uuid;
begin
  if p_intent_id is null then
    update public.deposit_requests set auto_purchase_status='not_requested',auto_purchase_note=v_note
      where id=p_deposit_request_id;
    return jsonb_build_object('status',v_auto_status,'note',v_note);
  end if;
  select * into v_intent from public.plan_deposit_intents
    where id=p_intent_id and user_id=p_user_id for update;
  if not found or v_intent.status<>'pending' then
    v_note:='The linked plan deposit selection is no longer active. Funds remain in Deposit Balance.';
    update public.deposit_requests
      set plan_id=coalesce(v_intent.plan_id,plan_id),
          auto_purchase_status='not_requested',auto_purchase_note=v_note
      where id=p_deposit_request_id;
    return jsonb_build_object('status','not_requested','note',v_note);
  end if;
  if v_intent.expires_at<=now() then
    update public.plan_deposit_intents set status='cancelled',outcome='expired',consumed_at=now()
      where id=v_intent.id;
    v_auto_status:='expired';
    v_note:='The plan deposit selection expired. Funds remain in Deposit Balance.';
  else
    select * into v_plan from public.gforce_investment_plans
      where id=v_intent.plan_id and is_active=true;
    if not found then
      v_auto_status:='plan_unavailable';
      v_note:='The selected plan is no longer available. Funds remain in Deposit Balance.';
    elsif p_amount<coalesce(
      (select upm.minimum_amount from public.user_plan_minimums upm
        where upm.user_id=p_user_id and upm.plan_id=v_plan.id),
      v_plan.min_amount
    ) or p_amount>v_plan.max_amount then
      v_auto_status:='not_eligible';
      v_note:='The verified deposit is outside this plan''s minimum and maximum. Funds remain in Deposit Balance.';
    else
      insert into public.ledger_entries
        (user_id,amount,entry_type,description,reference_type,reference_id,created_by)
      values(p_user_id,-round(p_amount,8),'investment',
        'Plan purchased automatically from verified deposit','plan_purchase_deposit',null,p_actor_id)
      returning id into v_investment_ledger_id;
      insert into public.user_investments
        (user_id,ledger_entry_id,plan_id,amount,rate,status,starts_at,ends_at,note)
      values(
        p_user_id,v_investment_ledger_id,v_plan.id,round(p_amount,8),v_plan.percentage,'active',now(),
        case when lower(v_plan.duration_unit)='hours'
          then now()+(v_plan.duration_value||' hours')::interval
          else now()+(v_plan.duration_value||' days')::interval end,
        'Plan purchased automatically after verified deposit'
      ) returning id into v_investment_id;
      update public.ledger_entries set reference_id=v_investment_id where id=v_investment_ledger_id;
      v_auto_status:='purchased';
      v_note:='Verified deposit automatically purchased '||v_plan.name||'.';
      insert into public.audit_logs(actor_id,action,entity_type,entity_id,details)
      values(p_actor_id,'plan_auto_purchased_from_deposit','user_investment',v_investment_id,
        jsonb_build_object('user_id',p_user_id,'deposit_request_id',p_deposit_request_id,
          'plan_id',v_plan.id,'plan_name',v_plan.name,'amount',round(p_amount,8),'rate',v_plan.percentage));
    end if;
    update public.plan_deposit_intents
      set status='consumed',
          outcome=case when v_auto_status='purchased' then 'purchased'
                       when v_auto_status='not_eligible' then 'not_eligible'
                       else 'plan_unavailable' end,
          consumed_at=now()
      where id=v_intent.id;
  end if;
  update public.deposit_requests
    set plan_id=v_intent.plan_id,plan_deposit_intent_id=v_intent.id,
        auto_purchase_status=v_auto_status,auto_purchase_note=v_note
    where id=p_deposit_request_id;
  return jsonb_build_object('status',v_auto_status,'note',v_note,
    'plan_id',v_intent.plan_id,'investment_id',v_investment_id);
end;
$function$;

REVOKE ALL ON FUNCTION private.zc_apply_plan_deposit_intent(uuid,uuid,uuid,numeric,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
