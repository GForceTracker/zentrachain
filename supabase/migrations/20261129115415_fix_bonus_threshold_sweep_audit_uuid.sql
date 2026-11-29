
-- audit_logs.entity_id is UUID in this schema; keep the caller's user UUID typed.
CREATE OR REPLACE FUNCTION private.zc_sweep_bonus_for_user(p_user_id uuid)
RETURNS numeric(20,8)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_minimum numeric(20,8);
  v_bonus numeric(20,8);
  v_release numeric(20,8);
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
  VALUES(p_user_id,'bonus_moved_to_available','profile',p_user_id,
   pg_catalog.jsonb_build_object('amount',v_release,'minimum_withdrawal',v_minimum,
    'source_bucket','bonus','destination_bucket','available'));
  RETURN v_release;
END;
$function$;
