import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { HDNodeWallet } from "npm:ethers@6.13.5";
import { legacyBuggyTronAddressFromPublicKey, tronAddressFromPublicKey } from "../_shared/tron-address.ts";
import { mnemonicToSeedSync, validateMnemonic } from "npm:@scure/bip39@1.5.4";
import { wordlist } from "npm:@scure/bip39@1.5.4/wordlists/english";
import { HDKey } from "npm:@scure/bip32@1.4.0";
import { derivePath as deriveEd25519Path } from "npm:ed25519-hd-key@1.3.0";
import { Keypair } from "npm:@solana/web3.js@1.95.3";
import { sha256 } from "npm:@noble/hashes@1.5.0/sha256";
import { ripemd160 } from "npm:@noble/hashes@1.5.0/ripemd160";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MNEMONIC = (Deno.env.get("WALLET_MNEMONIC") ?? "").trim().split(/\s+/).filter(Boolean).join(" ");

const ASSETS: Record<string, { asset: string; network: string; path: (i: number) => string; kind: string }> = {
  "usdt-trc20": { asset: "USDT", network: "TRC20", path: i => `m/44'/195'/0'/0/${i}`, kind: "tron" },
  "usdt-erc20": { asset: "USDT", network: "ERC20", path: i => `m/44'/60'/0'/0/${i}`, kind: "evm" },
  "usdt-bep20": { asset: "USDT", network: "BEP20", path: i => `m/44'/60'/0'/0/${i}`, kind: "evm" },
  "btc-bitcoin": { asset: "BTC", network: "BITCOIN", path: i => `m/84'/0'/0'/0/${i}`, kind: "btc" },
  "trx-tron": { asset: "TRX", network: "TRON", path: i => `m/44'/195'/0'/0/${i}`, kind: "tron" },
  "doge-dogecoin": { asset: "DOGE", network: "DOGECOIN", path: i => `m/44'/3'/0'/0/${i}`, kind: "doge" },
  "sol-solana": { asset: "SOL", network: "SOLANA", path: i => `m/44'/501'/${i}'/0'`, kind: "sol" },
  "eth-ethereum": { asset: "ETH", network: "ETHEREUM", path: i => `m/44'/60'/0'/0/${i}`, kind: "evm" }
};

function bytesToHex(bytes: Uint8Array) { return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""); }
function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n,p)=>n+p.length,0)); let off=0;
  for (const p of parts) { out.set(p,off); off += p.length; } return out;
}
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array) {
  let n = BigInt("0x" + bytesToHex(bytes)); let out = "";
  while (n > 0n) { const r = Number(n % 58n); out = ALPHABET[r] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = "1" + out; else break; }
  return out;
}
function base58Check(payload: Uint8Array) {
  const first = sha256(payload); const checksum = sha256(first).slice(0,4);
  return base58(concat(payload,checksum));
}
const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function polymod(values: number[]) {
  const gen = [0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3]; let chk=1;
  for (const v of values) { const top=chk>>>25; chk=((chk&0x1ffffff)<<5)^v; for(let i=0;i<5;i++) if((top>>>i)&1) chk^=gen[i]; }
  return chk >>> 0;
}
function hrpExpand(hrp: string) {
  return [...Array.from(hrp,c=>c.charCodeAt(0)>>>5),0,...Array.from(hrp,c=>c.charCodeAt(0)&31)];
}
function convertBits(data: number[], from: number, to: number, pad: boolean) {
  let acc=0,bits=0; const ret:number[]=[]; const maxv=(1<<to)-1;
  for(const value of data) { if(value<0 || (value>>>from)!==0) throw new Error("Invalid bit group"); acc=(acc<<from)|value; bits+=from; while(bits>=to){bits-=to;ret.push((acc>>>bits)&maxv);} }
  if(pad) { if(bits) ret.push((acc<<(to-bits))&maxv); }
  else if(bits>=from || ((acc<<(to-bits))&maxv)!==0) throw new Error("Invalid padding");
  return ret;
}
function segwitAddress(program: Uint8Array) {
  const hrp="bc"; const data=[0,...convertBits(Array.from(program),8,5,true)];
  const values=[...hrpExpand(hrp),...data,0,0,0,0,0,0];
  const mod=polymod(values)^1; const sum=Array.from({length:6},(_,i)=>(mod>>>(5*(5-i)))&31);
  return hrp+"1"+[...data,...sum].map(v=>BECH32[v]).join("");
}
function deriveAddress(mnemonic: string, path: string, kind: string) {
  if (kind === "evm" || kind === "tron") {
    const w = HDNodeWallet.fromPhrase(mnemonic, undefined, path);
    if (kind === "evm") return w.address;
    return tronAddressFromPublicKey(w.signingKey.publicKey);
  }
  const seed = mnemonicToSeedSync(mnemonic);
  if (kind === "sol") {
    const derived = deriveEd25519Path(path, bytesToHex(seed));
    return Keypair.fromSeed(new Uint8Array(derived.key)).publicKey.toBase58();
  }
  const root = HDKey.fromMasterSeed(seed);
  const node = root.derive(path);
  if (!node.publicKey) throw new Error("Could not derive public key");
  const h160 = ripemd160(sha256(node.publicKey));
  if (kind === "btc") return segwitAddress(h160);
  return base58Check(concat(new Uint8Array([0x1e]),h160));
}
function response(data: unknown, status=200) {
  return new Response(JSON.stringify(data),{status,headers:{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info","Access-Control-Allow-Methods":"POST, OPTIONS","Content-Type":"application/json","Cache-Control":"no-store"}});
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok",{headers:{"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, apikey, content-type, x-client-info, x-supabase-api-version","Access-Control-Allow-Methods":"POST, OPTIONS","Access-Control-Max-Age":"86400","Vary":"Origin"}});
  if (req.method !== "POST") return response({error:"Method not allowed"},405);
  try {
    if (!SUPABASE_URL || !SERVICE_KEY) return response({error:"Wallet service is not configured"},503);
    const authHeader=req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return response({error:"Authentication required"},401);
    const userRes=await fetch(`${SUPABASE_URL}/auth/v1/user`,{headers:{apikey:SERVICE_KEY,Authorization:authHeader}});
    if (!userRes.ok) return response({error:"Invalid session"},401);
    const user=await userRes.json();
    if (!user?.id) return response({error:"Invalid session"},401);
    const body=await req.json();
    const amountUsd=Number(body.amount_usd);
    if (!Number.isFinite(amountUsd) || amountUsd <= 0) return response({error:"Enter a valid USD deposit amount"},400);
    const settingRes=await fetch(`${SUPABASE_URL}/rest/v1/site_settings?setting_key=eq.minimum_deposit_usd&select=numeric_value&limit=1`,{headers:{apikey:SERVICE_KEY,Authorization:`Bearer ${SERVICE_KEY}`}});
    if (!settingRes.ok) return response({error:"Minimum deposit setting is unavailable. Please try again later."},503);
    const settingRows=await settingRes.json();
    const minimumUsd=Number(settingRows?.[0]?.numeric_value ?? 10);
    if (!Number.isFinite(minimumUsd) || amountUsd < minimumUsd) return response({error:`Minimum deposit is ${minimumUsd.toFixed(2)} USD`},400);
    const assetNetworkId=String(body.asset_network_id ?? "");
    const config=ASSETS[assetNetworkId];
    if (!config) return response({error:"Unsupported asset/network"},400);
    const enabledRes=await fetch(`${SUPABASE_URL}/rest/v1/crypto_asset_networks?id=eq.${assetNetworkId}&select=is_enabled&limit=1`,{headers:{apikey:SERVICE_KEY,Authorization:`Bearer ${SERVICE_KEY}`}});
    const enabledRows=enabledRes.ok?await enabledRes.json():[];
    if (!enabledRows.length || enabledRows[0].is_enabled !== true) return response({error:"This deposit network is not enabled yet"},403);
    if (!MNEMONIC) return response({error:"Wallet master seed is missing. Add the WALLET_MNEMONIC secret in Supabase Edge Function secrets."},503);
    if (!validateMnemonic(MNEMONIC,wordlist)) return response({error:"WALLET_MNEMONIC is present but is not a valid English BIP-39 recovery phrase. Check the word spelling and word order in Supabase secrets."},503);

    const headers={apikey:SERVICE_KEY,Authorization:`Bearer ${SERVICE_KEY}`,"Content-Type":"application/json"};

    // ETH, USDT-ERC20 and USDT-BEP20 are EVM-compatible accounts. For each
    // user, allocate one globally unique BIP44 index and materialize all three
    // network records with the same address/private key. The network scanners
    // still process each chain and token contract independently.
    if (config.kind === "evm") {
      const reserveRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/reserve_evm_wallet_for_user`, {
        method: "POST", headers, body: JSON.stringify({ p_user_id: user.id }),
      });
      if (!reserveRes.ok) throw new Error("Could not reserve the user's shared EVM wallet");
      const allocations = await reserveRes.json();
      if (!Array.isArray(allocations) || allocations.length !== 1) throw new Error("Shared EVM wallet allocation is missing");
      const allocation = allocations[0];
      const index = Number(allocation.derivation_index);
      const path = String(allocation.derivation_path || "");
      if (!Number.isSafeInteger(index) || index < 0 || path !== `m/44'/60'/0'/0/${index}`) {
        throw new Error("Shared EVM wallet derivation metadata is invalid");
      }

      // Verify every saved address against the configured master mnemonic.
      // If the configured seed was changed, fail closed and do not overwrite it.
      const derivedAddress = deriveAddress(MNEMONIC, path, "evm");
      let address = String(allocation.address || "");
      if (address && address !== derivedAddress) {
        throw new Error("Stored EVM wallet does not match the configured master seed; manual recovery is required");
      }
      if (!address) {
        const completeRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/complete_evm_wallet_for_user`, {
          method: "POST",
          headers,
          body: JSON.stringify({ p_user_id: user.id, p_derivation_index: index, p_address: derivedAddress }),
        });
        if (!completeRes.ok) throw new Error("Could not complete the shared EVM wallet allocation");
        address = derivedAddress;
      }

      const materializeRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/materialize_evm_wallet_for_user`, {
        method: "POST", headers, body: JSON.stringify({ p_user_id: user.id }),
      });
      if (!materializeRes.ok) throw new Error("Could not activate the shared EVM wallet records");
      const walletRows = await materializeRes.json();
      if (!Array.isArray(walletRows) || walletRows.length !== 3) {
        throw new Error("ETH, USDT-ERC20 and USDT-BEP20 wallet records must be created together");
      }
      if (walletRows.some(row =>
        row.address !== address ||
        Number(row.derivation_index) !== index ||
        row.derivation_path !== path
      )) {
        throw new Error("The ETH, ERC20 and BEP20 wallet records do not match; activation was stopped");
      }
      const requested = walletRows.find(row => row.asset_network_id === assetNetworkId);
      if (!requested) throw new Error("The requested EVM deposit wallet is missing");
      return response({
        address: requested.address,
        asset: requested.asset_code,
        network: requested.network_code,
        created: !allocation.address,
        shared_evm_wallet: true,
      });
    }

    // TRX and USDT-TRC20 are the same TRON account for each user. Reserve the
    // user's one global TRON allocation, derive it from the master mnemonic,
    // and materialize both asset records transactionally in Postgres.
    if (config.kind === "tron") {
      const reserveRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/reserve_tron_wallet_for_user`, {
        method: "POST", headers, body: JSON.stringify({ p_user_id: user.id }),
      });
      if (!reserveRes.ok) throw new Error("Could not reserve the user's shared TRON wallet");
      const allocations = await reserveRes.json();
      if (!Array.isArray(allocations) || allocations.length !== 1) throw new Error("Shared TRON wallet allocation is missing");
      const allocation = allocations[0];
      let index = Number(allocation.derivation_index);
      let path = String(allocation.derivation_path || "");
      if (!Number.isSafeInteger(index) || index < 0 || path !== `m/44'/195'/0'/0/${index}`) {
        throw new Error("Shared TRON wallet derivation metadata is invalid");
      }

      // Derive the canonical TRON address from X || Y (without the 04 byte).
      // Rotate only when the saved address exactly matches the known historical
      // 65-byte hashing bug. Any other mismatch may mean the master seed changed.
      let derivedAddress = deriveAddress(MNEMONIC, path, "tron");
      let address = String(allocation.address || "");
      let rotated = false;
      if (address && address !== derivedAddress) {
        const publicKey = HDNodeWallet.fromPhrase(MNEMONIC, undefined, path).signingKey.publicKey;
        const legacyBugAddress = legacyBuggyTronAddressFromPublicKey(publicKey);
        if (address !== legacyBugAddress) {
          throw new Error("Stored TRON wallet does not match the configured master seed; no wallet was changed");
        }
        const rotateRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/rotate_tron_wallet_allocation_for_user`, {
          method: "POST",
          headers,
          body: JSON.stringify({ p_user_id: user.id, p_expected_address: address }),
        });
        if (!rotateRes.ok) throw new Error("Could not safely rotate the legacy TRON wallet allocation");
        const rotatedRows = await rotateRes.json();
        if (!Array.isArray(rotatedRows) || rotatedRows.length !== 1) {
          throw new Error("Safe TRON wallet rotation returned an unexpected result");
        }
        index = Number(rotatedRows[0].derivation_index);
        path = String(rotatedRows[0].derivation_path || "");
        address = String(rotatedRows[0].address || "");
        if (!Number.isSafeInteger(index) || index < 0 || path !== `m/44'/195'/0'/0/${index}` || address) {
          throw new Error("The rotated TRON wallet allocation failed validation");
        }
        derivedAddress = deriveAddress(MNEMONIC, path, "tron");
        rotated = true;
      }
      if (!address) {
        const completeRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/complete_tron_wallet_for_user`, {
          method: "POST",
          headers,
          body: JSON.stringify({ p_user_id: user.id, p_derivation_index: index, p_address: derivedAddress }),
        });
        if (!completeRes.ok) throw new Error("Could not complete the shared TRON wallet allocation");
        address = derivedAddress;
      }

      const materializeRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/materialize_tron_wallet_for_user`, {
        method: "POST", headers, body: JSON.stringify({ p_user_id: user.id }),
      });
      if (!materializeRes.ok) throw new Error("Could not activate the shared TRON wallet records");
      const walletRows = await materializeRes.json();
      if (!Array.isArray(walletRows) || walletRows.length !== 2) {
        throw new Error("Both TRX and USDT-TRC20 wallet records must be created together");
      }
      if (walletRows.some(row =>
        row.address !== address ||
        Number(row.derivation_index) !== index ||
        row.derivation_path !== path
      )) {
        throw new Error("The TRX and USDT-TRC20 wallet records do not match; activation was stopped");
      }
      const requested = walletRows.find(row => row.asset_network_id === assetNetworkId);
      if (!requested) throw new Error("The requested TRON deposit wallet is missing");
      return response({
        address: requested.address,
        asset: requested.asset_code,
        network: requested.network_code,
        created: !allocation.address || rotated,
        shared_tron_wallet: true,
      });
    }

    const existingRes=await fetch(`${SUPABASE_URL}/rest/v1/user_deposit_addresses?user_id=eq.${user.id}&asset_network_id=eq.${assetNetworkId}&select=id,address,derivation_path,asset_code,network_code&limit=1`,{headers});
    if (!existingRes.ok) throw new Error("Could not check existing wallet address");
    const existing=await existingRes.json();
    if (existing.length) return response({address:existing[0].address,asset:existing[0].asset_code,network:existing[0].network_code,created:false});

    const reserveRes=await fetch(`${SUPABASE_URL}/rest/v1/rpc/reserve_wallet_derivation_index`,{
      method:"POST",headers,body:JSON.stringify({p_asset_network_id:assetNetworkId})
    });
    if (!reserveRes.ok) throw new Error("Could not reserve wallet derivation index");
    const index=Number(await reserveRes.json());
    if (!Number.isSafeInteger(index) || index<0) throw new Error("Invalid derivation index");
    const path=config.path(index);
    const address=deriveAddress(MNEMONIC,path,config.kind);

    const insertRes=await fetch(`${SUPABASE_URL}/rest/v1/user_deposit_addresses`,{
      method:"POST",headers:{...headers,Prefer:"return=representation"},
      body:JSON.stringify({user_id:user.id,asset_network_id:assetNetworkId,asset_code:config.asset,network_code:config.network,address,derivation_index:index,derivation_path:path})
    });
    if (!insertRes.ok) {
      const check=await fetch(`${SUPABASE_URL}/rest/v1/user_deposit_addresses?user_id=eq.${user.id}&asset_network_id=eq.${assetNetworkId}&select=address,asset_code,network_code&limit=1`,{headers});
      const rows=check.ok?await check.json():[];
      if(rows.length) return response({address:rows[0].address,asset:rows[0].asset_code,network:rows[0].network_code,created:false});
      throw new Error("Address could not be saved");
    }
    return response({address,asset:config.asset,network:config.network,created:true});
  } catch (e) {
    console.error("wallet address request failed",e);
    return response({error:"Unable to create a deposit address. Please try again later."},500);
  }
});