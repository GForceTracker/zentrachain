-- Align withdrawal_requests checks with the enabled multi-asset payout networks.
-- Keep the asset and network allowlists, and require each asset to use its
-- configured network(s). Existing withdrawal rows are preserved.

ALTER TABLE public.withdrawal_requests
  DROP CONSTRAINT IF EXISTS withdrawal_requests_asset_check,
  DROP CONSTRAINT IF EXISTS withdrawal_requests_network_check;

ALTER TABLE public.withdrawal_requests
  ADD CONSTRAINT withdrawal_requests_asset_check
    CHECK (asset IN ('USDT', 'BTC', 'ETH', 'TRX', 'SOL', 'DOGE')),
  ADD CONSTRAINT withdrawal_requests_network_check
    CHECK (network IN ('TRC20', 'ERC20', 'BEP20', 'BITCOIN', 'ETHEREUM', 'TRON', 'SOLANA', 'DOGECOIN')),
  ADD CONSTRAINT withdrawal_requests_asset_network_check
    CHECK (
      (asset = 'USDT' AND network IN ('TRC20', 'ERC20', 'BEP20'))
      OR (asset = 'BTC' AND network = 'BITCOIN')
      OR (asset = 'ETH' AND network = 'ETHEREUM')
      OR (asset = 'TRX' AND network = 'TRON')
      OR (asset = 'SOL' AND network = 'SOLANA')
      OR (asset = 'DOGE' AND network = 'DOGECOIN')
    );
