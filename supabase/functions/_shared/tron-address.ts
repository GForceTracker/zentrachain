import { keccak256 } from "npm:ethers@6.13.5";
import { sha256 } from "npm:@noble/hashes@1.5.0/sha256";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function base58(bytes: Uint8Array): string {
  let value = BigInt("0x" + Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join(""));
  let encoded = "";
  while (value > 0n) {
    const remainder = Number(value % 58n);
    encoded = ALPHABET[remainder] + encoded;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte === 0) encoded = "1" + encoded;
    else break;
  }
  return encoded;
}

/**
 * Derive the TRON mainnet Base58Check address from an uncompressed secp256k1
 * public key. TRON hashes X || Y (64 bytes), never the 0x04 format prefix.
 */
export function tronAddressFromPublicKey(publicKey: string): string {
  const normalized = String(publicKey || "").replace(/^0x/i, "");
  const coordinates = normalized.length === 130 && normalized.slice(0, 2).toLowerCase() === "04"
    ? normalized.slice(2)
    : normalized;

  if (coordinates.length !== 128 || !/^[0-9a-f]{128}$/i.test(coordinates)) {
    throw new Error("Invalid uncompressed secp256k1 public key");
  }

  const publicKeyHash = keccak256("0x" + coordinates);
  const payload = concat(
    new Uint8Array([0x41]),
    new Uint8Array(publicKeyHash.slice(-40).match(/../g)!.map(byte => parseInt(byte, 16))),
  );
  const checksum = sha256(sha256(payload)).slice(0, 4);
  return base58(concat(payload, checksum));
}

/**
 * Compute the historical, incorrect TRON address used by the old generator.
 * This hashes the 65-byte 04 || X || Y key and is for migration detection only.
 * Never use this function to create or validate a spendable wallet address.
 */
export function legacyBuggyTronAddressFromPublicKey(publicKey: string): string {
  const normalized = String(publicKey || "").replace(/^0x/i, "");
  if (normalized.length !== 130 || normalized.slice(0, 2).toLowerCase() !== "04" || !/^[0-9a-f]{130}$/i.test(normalized)) {
    throw new Error("Invalid uncompressed secp256k1 public key for legacy-address detection");
  }
  const publicKeyHash = keccak256("0x" + normalized);
  const payload = concat(
    new Uint8Array([0x41]),
    new Uint8Array(publicKeyHash.slice(-40).match(/../g)!.map(byte => parseInt(byte, 16))),
  );
  const checksum = sha256(sha256(payload)).slice(0, 4);
  return base58(concat(payload, checksum));
}
