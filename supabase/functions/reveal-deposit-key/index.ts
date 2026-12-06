import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { HDNodeWallet } from "npm:ethers@6.13.5";
import { legacyBuggyTronAddressFromPublicKey, tronAddressFromPublicKey } from "../_shared/tron-address.ts";
import { mnemonicToSeedSync, validateMnemonic } from "npm:@scure/bip39@1.5.4";
import { wordlist } from "npm:@scure/bip39@1.5.4/wordlists/english";
import { HDKey } from "npm:@scure/bip32@1.4.0";
import { derivePath as deriveEd25519Path } from "npm:ed25519-hd-key@1.3.0";
import { Keypair } from "npm:@solana/web3.js@1.95.3";
import { sha256 } from "npm:@noble/hashes@1.5.0/sha256";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MNEMONIC = (Deno.env.get("WALLET_MNEMONIC") ?? "").trim().split(/\s+/).filter(Boolean).join(" ");

function bytesToHex(bytes: Uint8Array) { return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""); }
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; } return out;
}
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array) {
  let n = BigInt("0x" + bytesToHex(bytes)); let out = "";
  while (n > 0n) { const r = Number(n % 58n); out = ALPHABET[r] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = "1" + out; else break; }
  return out;
}
function wifEncode(priv: Uint8Array, compressed: boolean): string {
  const body = compressed ? concat(new Uint8Array([0x80]), priv, new Uint8Array([0x01])) : concat(new Uint8Array([0x80]), priv);
  const h1 = sha256(body); const h2 = sha256(h1);
  return base58(concat(body, h2.slice(0, 4)));
}
function kindOf(asset: string, network: string): string {
  const n = String(network || "").toUpperCase();
  if (n === "BITCOIN") return "btc";
  if (n === "DOGECOIN") return "doge";
  if (n === "SOLANA") return "sol";
  if (n === "TRC20" || n === "TRON") return "tron";
  return "evm";
}

function response(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Max-Age": "86400", "Vary": "Origin" } });
  if (req.method !== "POST") return response({ error: "Method not allowed" }, 405);
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) return response({ error: "Key service is not configured" }, 503);
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return response({ error: "Authentication required" }, 401);
    const userRes = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: SERVICE_KEY, Authorization: authHeader } });
    if (!userRes.ok) return response({ error: "Invalid session" }, 401);
    const user = await userRes.json();
    if (!user?.id) return response({ error: "Invalid session" }, 401);
    const profRes = await fetch(`${SUPABASE_URL}/rest/v1/profiles?id=eq.${user.id}&select=role&limit=1`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } });
    const profRows = profRes.ok ? await profRes.json() : [];
    if (!profRows.length || profRows[0].role !== "admin") return response({ error: "Administrator access required" }, 403);
    if (!MNEMONIC) return response({ error: "WALLET_MNEMONIC secret is missing on this project" }, 503);
    if (!validateMnemonic(MNEMONIC, wordlist)) return response({ error: "WALLET_MNEMONIC is not a valid BIP-39 phrase" }, 503);
    const body = await req.json();
    const depositId = String(body.deposit_address_id ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(depositId)) return response({ error: "Invalid deposit address id" }, 400);
    const rowRes = await fetch(`${SUPABASE_URL}/rest/v1/user_deposit_addresses?id=eq.${depositId}&select=id,user_id,address,asset_code,network_code,derivation_path,address_status&limit=1`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } });
    const rows = rowRes.ok ? await rowRes.json() : [];
    if (!rows.length) return response({ error: "Deposit address not found" }, 404);
    const row = rows[0];
    if (!["active", "legacy", "disabled"].includes(String(row.address_status || ""))) {
      return response({ error: "This wallet record has an unsupported status. No private key was released." }, 409);
    }
    const path = String(row.derivation_path ?? "");
    if (!path.startsWith("m/")) return response({ error: "This deposit wallet has no derivation path recorded" }, 400);
    const kind = kindOf(row.asset_code, row.network_code);
    const out: Record<string, unknown> = { address: row.address, asset_code: row.asset_code, network_code: row.network_code, derivation_path: path, kind };
    const blockchainDepositId = String(body.blockchain_deposit_id ?? "");
    if (blockchainDepositId) {
      if (!/^[0-9a-f-]{36}$/i.test(blockchainDepositId)) {
        return response({ error: "Invalid blockchain deposit id. No private key was released." }, 400);
      }
      const chainRes = await fetch(
        `${SUPABASE_URL}/rest/v1/blockchain_deposits?id=eq.${blockchainDepositId}&address_id=eq.${depositId}&select=id,user_id,to_address,asset_code,network_code,deposit_status&limit=1`,
        { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}` } },
      );
      if (!chainRes.ok) {
        return response({ error: "Could not verify the receiving transaction. No private key was released." }, 503);
      }
      const chainRows = await chainRes.json();
      if (!Array.isArray(chainRows) || chainRows.length !== 1) {
        return response({ error: "This transaction is not linked to the selected deposit wallet. No private key was released." }, 404);
      }
      const chain = chainRows[0];
      const sameAddress = kind === "evm"
        ? String(chain.to_address || "").toLowerCase() === String(row.address || "").toLowerCase()
        : String(chain.to_address || "") === String(row.address || "");
      if (
        String(chain.user_id) !== String(row.user_id) ||
        String(chain.asset_code).toUpperCase() !== String(row.asset_code).toUpperCase() ||
        String(chain.network_code).toUpperCase() !== String(row.network_code).toUpperCase() ||
        chain.deposit_status !== "credited" ||
        !sameAddress
      ) {
        return response({ error: "The on-chain receiving address does not match this wallet record. No private key was released." }, 409);
      }
    }

    if (kind === "evm" || kind === "tron") {
      const w = HDNodeWallet.fromPhrase(MNEMONIC, undefined, path);
      const derivedAddress = kind === "tron"
        ? tronAddressFromPublicKey(w.signingKey.publicKey)
        : w.address;
      const addressMatches = kind === "evm"
        ? derivedAddress.toLowerCase() === String(row.address).toLowerCase()
        : derivedAddress === String(row.address);
      if (!addressMatches) {
        console.error("wallet key derivation mismatch", {
          deposit_address_id: depositId,
          asset_code: row.asset_code,
          network_code: row.network_code,
          derivation_path: path,
        });
        const isLegacyTronDerivationBug = kind === "tron" &&
          legacyBuggyTronAddressFromPublicKey(w.signingKey.publicKey) === String(row.address);
        if (isLegacyTronDerivationBug) {
          return response({
            error: "This address matches ZentraChain's historical TRON public-key hashing bug. The private key at this derivation path controls the corrected address, not this saved receiving address. No private key was released. Do not send funds to either address until the wallet rotation is complete.",
            legacy_derivation_bug: true,
            saved_address: row.address,
            derived_address: derivedAddress,
            derivation_path: path,
          }, 409);
        }
        return response({
          error: "The derived private key does not control this saved deposit address. No key was released. Do not use this key or replace the wallet; the master seed or saved derivation record needs recovery.",
        }, 409);
      }
      out.private_key = w.signingKey.privateKey.slice(2);
    } else if (kind === "sol") {
      const seed = mnemonicToSeedSync(MNEMONIC);
      const derived = deriveEd25519Path(path, bytesToHex(seed));
      const key32 = new Uint8Array(derived.key);
      const keypair = Keypair.fromSeed(key32);
      if (keypair.publicKey.toBase58() !== String(row.address)) {
        return response({ error: "The derived private key does not control this saved Solana address. No key was released." }, 409);
      }
      const pub = keypair.publicKey.toBytes();
      out.solana = base58(concat(key32, pub));
      out.private_key = bytesToHex(key32);
    } else {
      const seed = mnemonicToSeedSync(MNEMONIC);
      const root = HDKey.fromMasterSeed(seed);
      const node = root.derive(path);
      if (!node.privateKey) throw new Error("Could not derive private key");
      const priv = new Uint8Array(node.privateKey);
      out.private_key = bytesToHex(priv);
      out.wif = wifEncode(priv, true);
    }
    await fetch(`${SUPABASE_URL}/rest/v1/audit_logs`, {
      method: "POST",
      headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ actor_id: user.id, action: "deposit_key_revealed", entity_type: "user_deposit_addresses", entity_id: depositId, details: { address: row.address, asset: row.asset_code, network: row.network_code, blockchain_deposit_id: blockchainDepositId || null } })
    });
    return response(out);
  } catch (e) {
    console.error("key reveal failed", e);
    return response({ error: "Could not derive the key. Please try again." }, 500);
  }
});
