-- Require the current per-chat session token for every state-changing action.
CREATE OR REPLACE FUNCTION public.zc_telegram_balance_action(p_telegram_user_id text, p_chat_id text, p_action text, p_member_code text DEFAULT NULL::text, p_bucket text DEFAULT NULL::text, p_amount numeric DEFAULT NULL::numeric, p_session_token uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  v_role text;
  v_action text := lower(btrim(coalesce(p_action, '')));
  v_bucket text;
  v_amount numeric(20,2);
  v_config private.telegram_bot_config%rowtype;
  v_manager_allowed boolean := false;
  v_target public.profiles%rowtype;
  v_session private.telegram_balance_sessions%rowtype;
  v_admin_user_id uuid;
  v_old_sub text;
  v_old_role text;
  v_old_claims text;
  v_ledger_id uuid;
  v_deposit numeric(20,2);
  v_available numeric(20,2);
  v_bonus numeric(20,2);
  v_after_deposit numeric(20,2);
  v_after_available numeric(20,2);
BEGIN
  v_role := coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'),
    ''
  );

  IF v_role <> 'service_role' THEN
    RAISE EXCEPTION 'Service role required';
  END IF;

  IF p_telegram_user_id IS NULL
     OR p_telegram_user_id !~ '^[0-9]{4,20}$'
     OR p_chat_id IS NULL
     OR p_chat_id !~ '^[0-9]{4,20}$'
     OR p_chat_id <> p_telegram_user_id THEN
    RAISE EXCEPTION 'Only an authorized private Telegram chat can manage balances';
  END IF;

  SELECT * INTO v_config
  FROM private.telegram_bot_config c
  WHERE c.singleton = 1
  FOR SHARE;

  IF NOT FOUND OR v_config.enabled IS NOT TRUE OR v_config.admin_user_id IS NULL THEN
    RAISE EXCEPTION 'Telegram admin bot is not active';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM private.telegram_bot_admins a
    WHERE a.telegram_user_id = p_telegram_user_id
      AND a.chat_id = p_chat_id
  ) INTO v_manager_allowed;

  IF NOT v_manager_allowed
     AND NOT (
       v_config.admin_telegram_user_id = p_telegram_user_id
       AND v_config.admin_chat_id = p_chat_id
     ) THEN
    RAISE EXCEPTION 'This Telegram User ID is not authorized to manage balances';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = v_config.admin_user_id
      AND p.role = 'admin'
  ) THEN
    RAISE EXCEPTION 'The connected website administrator is no longer active';
  END IF;

  v_admin_user_id := v_config.admin_user_id;

  IF v_action = 'begin' THEN
    INSERT INTO private.telegram_balance_sessions(
      chat_id, manager_telegram_user_id, session_token, target_user_id,
      member_code, bucket, amount, state, applied_ledger_id, created_at, updated_at
    ) VALUES (
      p_chat_id, p_telegram_user_id, pg_catalog.gen_random_uuid(), NULL,
      NULL, NULL, NULL, 'awaiting_member_code', NULL, now(), now()
    )
    ON CONFLICT (chat_id) DO UPDATE SET
      manager_telegram_user_id = EXCLUDED.manager_telegram_user_id,
      session_token = EXCLUDED.session_token,
      target_user_id = NULL,
      member_code = NULL,
      bucket = NULL,
      amount = NULL,
      state = 'awaiting_member_code',
      applied_ledger_id = NULL,
      created_at = now(),
      updated_at = now()
    RETURNING * INTO v_session;

    RETURN jsonb_build_object(
      'ok', true,
      'state', v_session.state,
      'session_token', v_session.session_token
    );
  END IF;

  IF v_action = 'lookup' THEN
    IF p_member_code IS NULL OR upper(btrim(p_member_code)) !~ '^ZC-[0-9A-F]{12}$' THEN
      RAISE EXCEPTION 'Enter a valid Member ID, for example ZC-12AB34CD56EF';
    END IF;

    SELECT * INTO v_target
    FROM public.profiles p
    WHERE p.member_code = upper(btrim(p_member_code))
      AND p.role = 'user';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'No customer account matches that Member ID';
    END IF;

    SELECT b.deposit_balance, b.available_funds, b.bonus_balance
      INTO v_deposit, v_available, v_bonus
    FROM private.zc_wallet_balance_buckets(v_target.id) b;

    INSERT INTO private.telegram_balance_sessions(
      chat_id, manager_telegram_user_id, session_token, target_user_id,
      member_code, bucket, amount, state, applied_ledger_id, created_at, updated_at
    ) VALUES (
      p_chat_id, p_telegram_user_id, pg_catalog.gen_random_uuid(), v_target.id,
      v_target.member_code, NULL, NULL, 'awaiting_bucket', NULL, now(), now()
    )
    ON CONFLICT (chat_id) DO UPDATE SET
      manager_telegram_user_id = EXCLUDED.manager_telegram_user_id,
      session_token = EXCLUDED.session_token,
      target_user_id = EXCLUDED.target_user_id,
      member_code = EXCLUDED.member_code,
      bucket = NULL,
      amount = NULL,
      state = 'awaiting_bucket',
      applied_ledger_id = NULL,
      created_at = now(),
      updated_at = now()
    RETURNING * INTO v_session;

    RETURN jsonb_build_object(
      'ok', true,
      'state', v_session.state,
      'session_token', v_session.session_token,
      'member_code', v_target.member_code,
      'full_name', coalesce(nullif(btrim(v_target.full_name), ''), 'Member'),
      'email', coalesce(v_target.email, ''),
      'deposit_balance', v_deposit,
      'available_funds', v_available,
      'bonus_balance', v_bonus
    );
  END IF;

  SELECT * INTO v_session
  FROM private.telegram_balance_sessions s
  WHERE s.chat_id = p_chat_id
    AND s.manager_telegram_user_id = p_telegram_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    IF v_action = 'status' THEN
      RETURN jsonb_build_object('ok', true, 'state', 'idle');
    END IF;
    RAISE EXCEPTION 'No balance session is active. Start with /balance';
  END IF;

  IF v_action IN ('bucket', 'prepare', 'confirm', 'cancel')
     AND (p_session_token IS NULL OR p_session_token IS DISTINCT FROM v_session.session_token) THEN
    RAISE EXCEPTION 'This balance action has expired. Start a new /balance session';
  END IF;

  IF v_action = 'status' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'state', v_session.state,
      'session_token', v_session.session_token,
      'member_code', v_session.member_code,
      'bucket', v_session.bucket
    );
  ELSIF v_action = 'cancel' THEN
    DELETE FROM private.telegram_balance_sessions
    WHERE chat_id = p_chat_id
      AND manager_telegram_user_id = p_telegram_user_id
      AND session_token = v_session.session_token;

    RETURN jsonb_build_object('ok', true, 'state', 'idle');
  ELSIF v_action = 'bucket' THEN
    v_bucket := lower(btrim(coalesce(p_bucket, '')));
    IF v_session.state <> 'awaiting_bucket' THEN
      RAISE EXCEPTION 'Select a customer account before choosing a balance';
    END IF;
    IF v_bucket NOT IN ('deposit', 'available') THEN
      RAISE EXCEPTION 'Choose Deposit Balance or Available Funds';
    END IF;

    SELECT * INTO v_target
    FROM public.profiles p
    WHERE p.id = v_session.target_user_id
      AND p.member_code = v_session.member_code
      AND p.role = 'user';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'The selected customer account is no longer available';
    END IF;

    UPDATE private.telegram_balance_sessions
    SET bucket = v_bucket,
        amount = NULL,
        state = 'awaiting_amount',
        updated_at = now()
    WHERE chat_id = p_chat_id
    RETURNING * INTO v_session;

    SELECT b.deposit_balance, b.available_funds, b.bonus_balance
      INTO v_deposit, v_available, v_bonus
    FROM private.zc_wallet_balance_buckets(v_target.id) b;

    RETURN jsonb_build_object(
      'ok', true,
      'state', v_session.state,
      'session_token', v_session.session_token,
      'member_code', v_target.member_code,
      'full_name', coalesce(nullif(btrim(v_target.full_name), ''), 'Member'),
      'bucket', v_bucket,
      'current_balance', CASE WHEN v_bucket = 'deposit' THEN v_deposit ELSE v_available END
    );
  ELSIF v_action = 'prepare' THEN
    IF v_session.state <> 'awaiting_amount' OR v_session.bucket IS NULL THEN
      RAISE EXCEPTION 'Choose Deposit Balance or Available Funds first';
    END IF;
    IF p_amount IS NULL THEN
      RAISE EXCEPTION 'Enter an amount';
    END IF;

    v_amount := round(p_amount, 2);
    IF v_amount = 0 THEN
      RAISE EXCEPTION 'Amount must be at least 0.01';
    END IF;

    SELECT * INTO v_target
    FROM public.profiles p
    WHERE p.id = v_session.target_user_id
      AND p.member_code = v_session.member_code
      AND p.role = 'user';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'The selected customer account is no longer available';
    END IF;

    SELECT b.deposit_balance, b.available_funds, b.bonus_balance
      INTO v_deposit, v_available, v_bonus
    FROM private.zc_wallet_balance_buckets(v_target.id) b;

    IF v_session.bucket = 'deposit' AND v_amount < 0 AND abs(v_amount) > v_deposit THEN
      RAISE EXCEPTION 'Deposit Balance is only % USD. Enter a smaller deduction', round(v_deposit, 2);
    ELSIF v_session.bucket = 'available' AND v_amount < 0 AND abs(v_amount) > v_available THEN
      RAISE EXCEPTION 'Available Funds are only % USD. Enter a smaller deduction', round(v_available, 2);
    END IF;

    v_after_deposit := CASE WHEN v_session.bucket = 'deposit' THEN v_deposit + v_amount ELSE v_deposit END;
    v_after_available := CASE WHEN v_session.bucket = 'available' THEN v_available + v_amount ELSE v_available END;

    UPDATE private.telegram_balance_sessions
    SET amount = v_amount,
        state = 'awaiting_confirmation',
        updated_at = now()
    WHERE chat_id = p_chat_id
    RETURNING * INTO v_session;

    RETURN jsonb_build_object(
      'ok', true,
      'state', v_session.state,
      'session_token', v_session.session_token,
      'member_code', v_target.member_code,
      'full_name', coalesce(nullif(btrim(v_target.full_name), ''), 'Member'),
      'bucket', v_session.bucket,
      'amount', v_amount,
      'current_balance', CASE WHEN v_session.bucket = 'deposit' THEN v_deposit ELSE v_available END,
      'new_balance', CASE WHEN v_session.bucket = 'deposit' THEN v_after_deposit ELSE v_after_available END,
      'deposit_balance', v_after_deposit,
      'available_funds', v_after_available
    );
  ELSIF v_action = 'confirm' THEN
    IF v_session.session_token <> p_session_token THEN
      RAISE EXCEPTION 'This confirmation has expired. Start a new /balance session';
    END IF;

    IF v_session.state = 'completed' AND v_session.applied_ledger_id IS NOT NULL THEN
      SELECT b.deposit_balance, b.available_funds, b.bonus_balance
        INTO v_deposit, v_available, v_bonus
      FROM private.zc_wallet_balance_buckets(v_session.target_user_id) b;

      RETURN jsonb_build_object(
        'ok', true,
        'already_applied', true,
        'ledger_entry_id', v_session.applied_ledger_id,
        'member_code', v_session.member_code,
        'bucket', v_session.bucket,
        'amount', v_session.amount,
        'deposit_balance', v_deposit,
        'available_funds', v_available,
        'bonus_balance', v_bonus
      );
    END IF;

    IF v_session.state <> 'awaiting_confirmation'
       OR v_session.target_user_id IS NULL
       OR v_session.bucket IS NULL
       OR v_session.amount IS NULL THEN
      RAISE EXCEPTION 'There is no balance adjustment waiting for confirmation';
    END IF;

    SELECT * INTO v_target
    FROM public.profiles p
    WHERE p.id = v_session.target_user_id
      AND p.member_code = v_session.member_code
      AND p.role = 'user';

    IF NOT FOUND THEN
      RAISE EXCEPTION 'The selected customer account is no longer available';
    END IF;

    -- Recheck the target bucket immediately before the ledger write.
    SELECT b.deposit_balance, b.available_funds, b.bonus_balance
      INTO v_deposit, v_available, v_bonus
    FROM private.zc_wallet_balance_buckets(v_target.id) b;

    IF v_session.bucket = 'deposit' AND v_session.amount < 0 AND abs(v_session.amount) > v_deposit THEN
      RAISE EXCEPTION 'Deposit Balance changed and can no longer cover this deduction';
    ELSIF v_session.bucket = 'available' AND v_session.amount < 0 AND abs(v_session.amount) > v_available THEN
      RAISE EXCEPTION 'Available Funds changed and can no longer cover this deduction';
    END IF;

    v_old_sub := current_setting('request.jwt.claim.sub', true);
    v_old_role := current_setting('request.jwt.claim.role', true);
    v_old_claims := current_setting('request.jwt.claims', true);

    PERFORM set_config('request.jwt.claim.sub', v_admin_user_id::text, true);
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config(
      'request.jwt.claims',
      jsonb_build_object('sub', v_admin_user_id::text, 'role', 'authenticated')::text,
      true
    );

    BEGIN
      v_ledger_id := public.admin_adjust_user_ledger(
        v_target.id,
        v_session.amount,
        v_session.bucket,
        'Telegram admin adjustment by Telegram User ID ' || p_telegram_user_id
      );
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
      PERFORM set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
      PERFORM set_config('request.jwt.claims', coalesce(v_old_claims, ''), true);
      RAISE;
    END;

    PERFORM set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);
    PERFORM set_config('request.jwt.claim.role', coalesce(v_old_role, ''), true);
    PERFORM set_config('request.jwt.claims', coalesce(v_old_claims, ''), true);

    UPDATE private.telegram_balance_sessions
    SET state = 'completed',
        applied_ledger_id = v_ledger_id,
        updated_at = now()
    WHERE chat_id = p_chat_id
      AND session_token = v_session.session_token;

    SELECT b.deposit_balance, b.available_funds, b.bonus_balance
      INTO v_deposit, v_available, v_bonus
    FROM private.zc_wallet_balance_buckets(v_target.id) b;

    RETURN jsonb_build_object(
      'ok', true,
      'already_applied', false,
      'ledger_entry_id', v_ledger_id,
      'member_code', v_target.member_code,
      'full_name', coalesce(nullif(btrim(v_target.full_name), ''), 'Member'),
      'bucket', v_session.bucket,
      'amount', v_session.amount,
      'deposit_balance', v_deposit,
      'available_funds', v_available,
      'bonus_balance', v_bonus
    );
  ELSE
    RAISE EXCEPTION 'Unsupported Telegram balance action';
  END IF;
END;
$function$

REVOKE ALL ON FUNCTION public.zc_telegram_balance_action(text, text, text, text, text, numeric, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.zc_telegram_balance_action(text, text, text, text, text, numeric, uuid)
  TO service_role;
