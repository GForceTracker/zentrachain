import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { HDNodeWallet, keccak256 } from "npm:ethers@6.13.5";
import { validateMnemonic } from "npm:@scure/bip39@1.5.4";
import { wordlist } from "npm:@scure/bip39@1.5.4/wordlists/english";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MNEMONIC = (Deno.env.get("WALLET_MNEMONIC") ?? "").trim().split(/\\s+/).filter(Boolean).join(" ");

function bytesToHex(bytes: Uint8Array) {
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array) {
  let n = BigInt("0x" + bytesToHex(bytes));
  let out = "";
  while (n > 0n) { const remainder = Number(n % 58n); out = ALPHABET[remainder] + out; n /= 58n; }
  for (const byte of bytes) { if (byte === 0) out = "1" + out; else break; }
  return out;
}
function base58Check(payload: Uint8Array) {
  const first = new Uint8Array(BufferlessSha256(payload));
  const checksum = new Uint8Array(BufferlessSha256(first)).slice(0, 4);
  return base58(concat(payload, checksum));
}
// TRON address derivation uses the same secp256k1 public key and Keccak-256
// account payload as the standard TRON BIP44 path.
import { sha256 } from "npm:@noble/hashes@1.5.0/sha256";
function BufferlessSha256(data: Uint8Array) { return sha256(data); }
function deriveTronAddress(path: string) {
  const wallet = HDNodeWallet.fromPhrase(MNEMONIC, undefined, path);
  const publicKey = wallet.signingKey.publicKey.slice(2);
  const digest = keccak256("0x" + publicKey);
  const payload = concat(
    new Uint8Array([0x41]),
    new Uint8Array(digest.slice(-40).match(/../g)!.map(x => parseInt(x, 16))),
  );
  return base58Check(payload);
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

    const legacyRows = await readJson(
      "user_deposit_addresses?select=user_id&asset_network_id=in.(trx-tron,usdt-trc20)&address_status=eq.legacy&order=user_id.asc",
    );
    const userIds = [...new Set((Array.isArray(legacyRows) ? legacyRows : []).map(x => String(x.user_id || "")).filter(Boolean))];
    const results: Array<{ user_id: string; status: string; derivation_index?: number }> = [];
    const failures: Array<{ user_id: string; error: string }> = [];

    for (const userId of userIds) {
      try {
        const reserved = await rpc("reserve_tron_wallet_for_user", { p_user_id: userId });
        if (!Array.isArray(reserved) || reserved.length !== 1) throw new Error("Wallet allocation reservation returned an unexpected result.");
        const allocation = reserved[0];
        const index = Number(allocation.derivation_index);
        const path = String(allocation.derivation_path || "");
        if (!Number.isSafeInteger(index) || index < 7 || path !== `m/44'/195'/0'/0/${index}`) {
          throw new Error("The new wallet derivation path failed validation.");
        }
        const derivedAddress = deriveTronAddress(path);
        let storedAddress = String(allocation.address || "");
        if (storedAddress && storedAddress !== derivedAddress) {
          throw new Error("The saved allocation does not match the configured wallet seed.");
        }
        if (!storedAddress) {
          await rpc("complete_tron_wallet_for_user", {
            p_user_id: userId,
            p_derivation_index: index,
            p_address: derivedAddress,
          });
          storedAddress = derivedAddress;
        }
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
        results.push({ user_id: userId, status: "replaced", derivation_index: index });
        await readJson("audit_logs", {
          method: "POST",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            actor_id: adminUser.id,
            action: "tron_wallets_replaced",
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
