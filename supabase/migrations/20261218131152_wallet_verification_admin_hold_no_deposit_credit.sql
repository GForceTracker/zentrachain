-- Wallet verification visibility, admin review and payment hold flow.
-- Verification transfers are quarantined in blockchain_deposits and never
-- inserted into deposit_requests or ledger_entries.

alter table public.wallet_verification_requests
  add column if not exists received_from_address text,
  add column if not exists verification_payment_matches boolean not null default false;

alter table public.blockchain_deposits
  drop constraint if exists blockchain_deposits_deposit_status_check;
alter table public.blockchain_deposits
  add constraint blockchain_deposits_deposit_status_check
  check (deposit_status = any (array[
    'detected'::text,'confirming'::text,'confirmed'::text,'credited'::text,
    'verification_pending'::text,'verification_approved'::text,
    'verification_rejected'::text,'ignored'::text,'reorged'::text
  ]));

alter table public.user_notifications
  drop constraint if exists user_notifications_notification_type_check;
alter table public.user_notifications
  add constraint user_notifications_notification_type_check
  check (notification_type = any (array[
    'welcome'::text,'referral_joined'::text,'referred_by'::text,
    'group_chat_message'::text,'admin_deposit_detected'::text,
    'wallet_verification_payment'::text
  ]));

drop trigger if exists zc_match_wallet_verification_deposit on public.blockchain_deposits;



revoke all on function public.create_wallet_verification_request(text,text) from public;
revoke all on function public.create_wallet_verification_request(text,text) from anon;
grant execute on function public.create_wallet_verification_request(text,text) to authenticated, service_role;





revoke all on function public.admin_review_wallet_verification(uuid,boolean,text) from public;
revoke all on function public.admin_review_wallet_verification(uuid,boolean,text) from anon;
grant execute on function public.admin_review_wallet_verification(uuid,boolean,text) to authenticated, service_role;
