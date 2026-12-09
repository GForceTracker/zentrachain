import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { ethers } from "npm:ethers@6.13.5";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const TRON_USDT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
// Preserve the deployed project's existing dedicated TRON provider settings.
const rawTronRpcBase = Deno.env.get("TRON_RPC_URL") || "https://tron-rpc.publicnode.com";
const TRON_RPC_BASE = rawTronRpcBase.endsWith("/") ? rawTronRpcBase.slice(0, -1) : rawTronRpcBase;
const TRON_PRO_API_KEY = (Deno.env.get("TRON_PRO_API_KEY") || "").trim();
const EVM_RPC: Record<string,string> = {
  ETHEREUM: "https://ethereum-rpc.publicnode.com",
  ERC20: "https://ethereum-rpc.publicnode.com",
  BEP20: "https://bsc-rpc.publicnode.com",
};
const EVM_USDT: Record<string,string> = {
  ERC20: "0xdAC17F958D2ee523a2206206994597C13D831ec7",
  BEP20: "0x55d398326f99059fF775485246999027B3197955",
};
const BTC_API = "https://mempool.space/api";
const DOGE_API = "https://blockbook.doge.zelcore.io/api/v2";
const SOLANA_RPC = "https://solana-rpc.publicnode.com";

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
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (TRON_PRO_API_KEY) headers["TRON-PRO-API-KEY"] = TRON_PRO_API_KEY;
  const cleanPath = path.startsWith("/") ? path.slice(1) : path;
  const result = await fetch(TRON_RPC_BASE + "/wallet/" + cleanPath, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
    cache: "no-store",
  });
  const raw = await result.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error("TRON RPC returned an unreadable response"); }
  const detail = String(data?.Error || data?.error?.message || data?.error || data?.message || "");
  if (!result.ok) throw new Error("TRON RPC request failed (" + result.status + ")" + (detail ? ": " + detail.slice(0, 180) : ""));
  if (detail) throw new Error("TRON RPC rejected the request: " + detail.slice(0, 180));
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

async function publicJson(url: string, body?: Record<string, unknown>) {
  const result = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json", "Accept": "application/json" } : { "Accept": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const raw = await result.text();
  let data: any = {};
  try { data = raw ? JSON.parse(raw) : {}; } catch { throw new Error("Blockchain balance provider returned unreadable data"); }
  if (!result.ok) throw new Error("Blockchain balance provider request failed (" + result.status + ")");
  return data;
}

async function evmBalance(address: string, network: "ETHEREUM" | "ERC20" | "BEP20", asset: string): Promise<number> {
  const provider = new ethers.JsonRpcProvider(EVM_RPC[network]);
  const chain = await provider.getNetwork();
  const expectedChainId = network === "BEP20" ? 56n : 1n;
  if (chain.chainId !== expectedChainId) throw new Error("The RPC provider returned the wrong EVM chain");

  if (asset === "ETH" && network === "ETHEREUM") {
    const units = await provider.getBalance(address);
    const amount = Number(ethers.formatEther(units));
    if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid ETH balance response");
    return amount;
  }

  if (asset === "USDT" && (network === "ERC20" || network === "BEP20")) {
    const contract = new ethers.Contract(
      EVM_USDT[network],
      ["function balanceOf(address) view returns (uint256)"],
      provider,
    );
    const units: bigint = await contract.balanceOf(address);
    const decimals = network === "BEP20" ? 18 : 6;
    const amount = Number(ethers.formatUnits(units, decimals));
    if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid USDT balance response");
    return amount;
  }
  throw new Error("Unsupported EVM asset/network combination");
}

async function bitcoinBalance(address: string): Promise<number> {
  const data = await publicJson(BTC_API + "/address/" + encodeURIComponent(address));
  const stats = data?.chain_stats || {};
  const funded = Number(stats.funded_txo_sum ?? 0);
  const spent = Number(stats.spent_txo_sum ?? 0);
  const sats = funded - spent;
  const amount = sats / 1e8;
  if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid confirmed Bitcoin balance response");
  return amount;
}

async function dogecoinBalance(address: string): Promise<number> {
  const data = await publicJson(DOGE_API + "/address/" + encodeURIComponent(address));
  // Blockbook reports DOGE balances in koinus (1 DOGE = 100,000,000 koinus).
  const amount = Number(data?.balance ?? NaN) / 1e8;
  if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid confirmed Dogecoin balance response");
  return amount;
}

async function solanaBalance(address: string): Promise<number> {
  const data = await publicJson(SOLANA_RPC, {
    jsonrpc: "2.0",
    id: 1,
    method: "getBalance",
    params: [address, { commitment: "confirmed" }],
  });
  if (data?.error) throw new Error("Solana balance request was rejected");
  const lamports = Number(data?.result?.value);
  const amount = lamports / 1e9;
  if (!Number.isFinite(amount) || amount < 0) throw new Error("Invalid confirmed Solana balance response");
  return amount;
}

async function liveWalletBalance(asset: string, network: string, address: string): Promise<number> {
  if (asset === "TRX" && network === "TRON") return tronBalance(address, "TRX");
  if (asset === "USDT" && network === "TRC20") return tronBalance(address, "USDT");
  if ((asset === "ETH" && network === "ETHEREUM") ||
      (asset === "USDT" && (network === "ERC20" || network === "BEP20"))) {
    return evmBalance(address, network as "ETHEREUM" | "ERC20" | "BEP20", asset);
  }
  if (asset === "BTC" && network === "BITCOIN") return bitcoinBalance(address);
  if (asset === "DOGE" && network === "DOGECOIN") return dogecoinBalance(address);
  if (asset === "SOL" && network === "SOLANA") return solanaBalance(address);
  throw new Error("This asset/network is not supported by the live treasury reader");
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]);
    }
  }
  const count = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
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
      "user_deposit_addresses?address_status=in.(active,legacy)" +
      "&select=id,user_id,asset_network_id,asset_code,network_code,address,address_status,created_at" +
      "&order=user_id.asc,created_at.asc&limit=1000",
    );
    if (!Array.isArray(addressRows)) throw new Error("Could not read active and legacy treasury wallet records");

    const wallets = await mapWithConcurrency(addressRows, 12, async (row: any) => {
      const asset = String(row.asset_code || "").toUpperCase();
      const network = String(row.network_code || "").toUpperCase();
      const status = String(row.address_status || "").toLowerCase();
      const address = String(row.address || "");
      const base = {
        address_id: String(row.id || ""),
        user_id: String(row.user_id || ""),
        asset_network_id: String(row.asset_network_id || ""),
        asset_code: asset,
        network_code: network,
        address_status: status,
        address,
        unit: asset,
      };

      if (!address || !["active", "legacy"].includes(status)) {
        return { ...base, ok: false, balance: null, error: "Wallet record is incomplete" };
      }

      try {
        const balance = await liveWalletBalance(asset, network, address);
        return { ...base, ok: true, balance, error: null };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Live balance request failed";
        console.error("Treasury live balance query failed", {
          asset,
          network,
          status,
          address_hint: address.slice(0, 4),
          error: message.slice(0, 180),
        });
        return { ...base, ok: false, balance: null, error: "Live balance could not be verified on " + network };
      }
    });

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
