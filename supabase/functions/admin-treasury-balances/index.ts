import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { ethers } from "npm:ethers@6.13.5";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Max-Age": "86400",
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Vary": "Origin",
    },
  });
}

const serviceHeaders = {
  apikey: SERVICE_KEY,
  Authorization: "Bearer " + SERVICE_KEY,
  "Content-Type": "application/json",
};

async function readJson(path: string) {
  const result = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    headers: serviceHeaders,
    signal: AbortSignal.timeout(12000),
  });
  const raw = await result.text();
  if (!result.ok) throw new Error("Treasury database lookup failed (" + result.status + ")");
  return raw ? JSON.parse(raw) : null;
}

function base58Decode(value: string): Uint8Array {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const ch of value) {
    const digit = alphabet.indexOf(ch);
    if (digit < 0) throw new Error("Invalid TRON address encoding");
    n = n * 58n + BigInt(digit);
  }
  const body: number[] = [];
  while (n > 0n) {
    body.unshift(Number(n & 255n));
    n >>= 8n;
  }
  let zeros = 0;
  while (zeros < value.length && value[zeros] === "1") zeros++;
  return new Uint8Array([...new Array(zeros).fill(0), ...body]);
}

function tronAddressHex(address: string): string {
  const decoded = base58Decode(address);
  if (decoded.length !== 25) throw new Error("Invalid TRON address length");
  const payload = decoded.slice(0, 21);
  const first = ethers.getBytes(ethers.sha256(payload));
  const checksum = ethers.getBytes(ethers.sha256(first)).slice(0, 4);
  for (let i = 0; i < 4; i++) {
    if (decoded[21 + i] !== checksum[i]) throw new Error("Invalid TRON address checksum");
  }
  if (payload[0] !== 0x41) throw new Error("Invalid TRON address prefix");
  return Array.from(payload.slice(1), x => x.toString(16).padStart(2, "0")).join("");
}

async function tronJson(path: string, body?: Record<string, unknown>) {
  const result = await fetch("https://api.trongrid.io/wallet/" + path, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const raw = await result.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error("TRON RPC returned an unreadable response"); }
  if (!result.ok) throw new Error("TRON RPC request failed (" + result.status + ")");
  return data;
}

async function tronBalance(address: string, asset: "TRX" | "USDT"): Promise<number> {
  if (asset === "TRX") {
    const account = await tronJson("getaccount", { address, visible: true });
    const balance = Number(account?.balance ?? 0) / 1e6;
    if (!Number.isFinite(balance) || balance < 0) throw new Error("Invalid TRX balance response");
    return balance;
  }

  const parameter = tronAddressHex(address).padStart(64, "0");
  const result = await tronJson("triggerconstantcontract", {
    owner_address: address,
    contract_address: TRON_USDT,
    function_selector: "balanceOf(address)",
    parameter,
    visible: true,
  });
  if (result?.result?.result === false) throw new Error("TRC20 balance query was rejected");
  const hex = String(result?.constant_result?.[0] ?? "");
  if (!/^[0-9a-fA-F]+$/.test(hex)) throw new Error("TRC20 balance response was incomplete");
  const units = BigInt("0x" + hex);
  const balance = Number(units) / 1e6;
  if (!Number.isFinite(balance) || balance < 0) throw new Error("Invalid USDT balance response");
  return balance;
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
    if (!SUPABASE_URL || !SERVICE_KEY) return response({ error: "Treasury balance service is not configured" }, 503);
    const authorization = req.headers.get("Authorization") ?? "";
    if (!authorization.startsWith("Bearer ")) return response({ error: "Authentication required" }, 401);

    const authResponse = await fetch(SUPABASE_URL + "/auth/v1/user", {
      headers: { apikey: SERVICE_KEY, Authorization: authorization },
      signal: AbortSignal.timeout(12000),
    });
    if (!authResponse.ok) return response({ error: "Invalid session" }, 401);
    const adminUser = await authResponse.json();
    if (!adminUser?.id) return response({ error: "Invalid session" }, 401);

    const profileRows = await readJson(
      "profiles?id=eq." + encodeURIComponent(String(adminUser.id)) + "&select=role&limit=1",
    );
    if (!Array.isArray(profileRows) || profileRows[0]?.role !== "admin") {
      return response({ error: "Administrator access required" }, 403);
    }

    const addressRows = await readJson(
      "user_deposit_addresses?asset_network_id=in.(trx-tron,usdt-trc20)" +
      "&address_status=in.(active,legacy)" +
      "&select=id,user_id,asset_code,network_code,address,address_status" +
      "&order=user_id.asc,created_at.asc&limit=1000",
    );
    if (!Array.isArray(addressRows)) throw new Error("Could not read TRON treasury wallet records");

    const wallets = await Promise.all(addressRows.map(async (row: any) => {
      const asset = String(row.asset_code || "").toUpperCase();
      const network = String(row.network_code || "").toUpperCase();
      const status = String(row.address_status || "").toLowerCase();
      const address = String(row.address || "");
      const base = {
        address_id: String(row.id || ""),
        user_id: String(row.user_id || ""),
        asset_code: asset,
        network_code: network,
        address_status: status,
        address,
        unit: asset,
      };

      if (!address || !["active", "legacy"].includes(status) ||
          !((asset === "TRX" && network === "TRON") || (asset === "USDT" && network === "TRC20"))) {
        return { ...base, ok: false, balance: null, error: "Wallet record is incomplete" };
      }

      try {
        const balance = await tronBalance(address, asset as "TRX" | "USDT");
        return { ...base, ok: true, balance, error: null };
      } catch {
        return { ...base, ok: false, balance: null, error: "Live balance could not be verified from TRON" };
      }
    }));

    return response({
      ok: true,
      checked_at: new Date().toISOString(),
      wallets,
    });
  } catch (error) {
    console.error("Admin treasury balance read failed:", error);
    return response({ error: error instanceof Error ? error.message : "Could not read live treasury balances" }, 500);
  }
});
