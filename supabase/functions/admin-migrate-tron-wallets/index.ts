import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { HDNodeWallet } from "npm:ethers@6.13.5";
import { legacyBuggyTronAddressFromPublicKey, tronAddressFromPublicKey } from "../_shared/tron-address.ts";
import { validateMnemonic } from "npm:@scure/bip39@1.5.4";
import { wordlist } from "npm:@scure/bip39@1.5.4/wordlists/english";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MNEMONIC = (Deno.env.get("WALLET_MNEMONIC") ?? "").trim().split(/\s+/).filter(Boolean).join(" ");

function deriveTronAddress(path: string) {
  const wallet = HDNodeWallet.fromPhrase(MNEMONIC, undefined, path);
  return tronAddressFromPublicKey(wallet.signingKey.publicKey);
}
function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}
const serviceHeaders = {
  apikey: SERVICE_KEY,
  Authorization: `Bearer ${SERVICE_KEY}`,
  "Content-Type": "application/json",
};
async function readJson(path: string, init: RequestInit = {}) {
  const result = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...serviceHeaders, ...(init.headers || {}) } });
  const body = await result.text();
  if (!result.ok) throw new Error(`Supabase request failed (${result.status})`);
  return body ? JSON.parse(body) : null;
}
async function rpc(name: string, body: Record<string, unknown>) {
  return await readJson(`rpc/${name}`, { method: "POST", body: JSON.stringify(body) });
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    },
  });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) return response({ error: "Wallet replacement service is not configured" }, 503);
    const authorization = req.headers.get("Authorization") ?? "";
    if (!authorization.startsWith("Bearer ")) return response({ error: "Authentication required" }, 401);
    const authRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SERVICE_KEY, Authorization: authorization },
    });
    if (!authRes.ok) return response({ error: "Invalid session" }, 401);
    const adminUser = await authRes.json();
    if (!adminUser?.id) return response({ error: "Invalid session" }, 401);
    const profiles = await readJson(`profiles?id=eq.${encodeURIComponent(adminUser.id)}&select=role&limit=1`);
    if (!Array.isArray(profiles) || profiles[0]?.role !== "admin") return response({ error: "Administrator access required" }, 403);
    if (!MNEMONIC || !validateMnemonic(MNEMONIC, wordlist)) {
      return response({ error: "Wallet master seed is missing or invalid; no wallet records were changed." }, 503);
    }

    const enabled = await readJson("crypto_asset_networks?id=in.(trx-tron,usdt-trc20)&select=id,is_enabled");
    const enabledIds = new Set((Array.isArray(enabled) ? enabled : []).filter(x => x.is_enabled === true).map(x => x.id));
    if (!enabledIds.has("trx-tron") || !enabledIds.has("usdt-trc20")) {
      return response({ error: "Both TRX and USDT-TRC20 must be enabled before replacing wallets." }, 409);
    }

    const tronRows = await readJson(
      "user_deposit_addresses?select=user_id&asset_network_id=in.(trx-tron,usdt-trc20)&address_status=in.(active,legacy)&order=user_id.asc",
    );
    const userIds = [...new Set((Array.isArray(tronRows) ? tronRows : []).map(x => String(x.user_id || "")).filter(Boolean))];
    const results: Array<{ user_id: string; status: string; derivation_index?: number }> = [];
    const failures: Array<{ user_id: string; error: string }> = [];

    for (const userId of userIds) {
      try {
        const reserved = await rpc("reserve_tron_wallet_for_user", { p_user_id: userId });
        if (!Array.isArray(reserved) || reserved.length !== 1) throw new Error("Wallet allocation reservation returned an unexpected result.");
        const allocation = reserved[0];
        let index = Number(allocation.derivation_index);
        let path = String(allocation.derivation_path || "");
        if (!Number.isSafeInteger(index) || index < 7 || path !== `m/44'/195'/0'/0/${index}`) {
          throw new Error("The new wallet derivation path failed validation.");
        }
        let derivedAddress = deriveTronAddress(path);
        let storedAddress = String(allocation.address || "");
        let rotated = false;
        let created = false;
        if (storedAddress && storedAddress !== derivedAddress) {
          const publicKey = HDNodeWallet.fromPhrase(MNEMONIC, undefined, path).signingKey.publicKey;
          const legacyBugAddress = legacyBuggyTronAddressFromPublicKey(publicKey);
          if (storedAddress !== legacyBugAddress) {
            throw new Error("The saved allocation does not match the configured wallet seed.");
          }
          const rotatedAllocation = await rpc("rotate_tron_wallet_allocation_for_user", {
            p_user_id: userId,
            p_expected_address: storedAddress,
          });
          if (!Array.isArray(rotatedAllocation) || rotatedAllocation.length !== 1) {
            throw new Error("The legacy TRON allocation could not be safely rotated.");
          }
          index = Number(rotatedAllocation[0].derivation_index);
          path = String(rotatedAllocation[0].derivation_path || "");
          storedAddress = String(rotatedAllocation[0].address || "");
          if (!Number.isSafeInteger(index) || index < 7 || path !== `m/44'/195'/0'/0/${index}` || storedAddress) {
            throw new Error("The rotated TRON derivation path failed validation.");
          }
          derivedAddress = deriveTronAddress(path);
          rotated = true;
        }
        if (!storedAddress) {
          await rpc("complete_tron_wallet_for_user", {
            p_user_id: userId,
            p_derivation_index: index,
            p_address: derivedAddress,
          });
          storedAddress = derivedAddress;
          created = true;
        }
        if (!rotated && !created) continue;
        const materialized = await rpc("materialize_tron_wallet_for_user", { p_user_id: userId });
        if (!Array.isArray(materialized) || materialized.length !== 2) {
          throw new Error("The new TRX and USDT-TRC20 wallet pair was not created.");
        }
        const ids = new Set(materialized.map(x => x.asset_network_id));
        if (!ids.has("trx-tron") || !ids.has("usdt-trc20") || materialized.some(x =>
          x.address !== storedAddress ||
          Number(x.derivation_index) !== index ||
          x.derivation_path !== path
        )) {
          throw new Error("The new TRX and USDT-TRC20 wallets do not match.");
        }
        results.push({ user_id: userId, status: rotated ? "replaced" : "created", derivation_index: index });
        await readJson("audit_logs", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            actor_id: adminUser.id,
            action: rotated ? "tron_wallets_replaced" : "tron_wallets_created",
            entity_type: "user",
            entity_id: userId,
            details: { derivation_index: index, legacy_records_preserved: true },
          }),
        }).catch(() => null);
      } catch (_error) {
        failures.push({ user_id: userId, error: "Wallet replacement failed validation. Check server logs before retrying." });
      }
    }

    const body = {
      ok: failures.length === 0,
      total_users: userIds.length,
      migrated_users: results.length,
      failed_users: failures.length,
      active_wallet_rows_created: results.length * 2,
      legacy_records_preserved: true,
      results,
      failures,
    };
    return response(body, failures.length ? 207 : 200);
  } catch (error) {
    console.error("admin TRON wallet replacement failed", error);
    return response({ error: "Wallet replacement failed. No old wallet records were deleted." }, 500);
  }
});
