import { legacyBuggyTronAddressFromPublicKey, tronAddressFromPublicKey } from "../_shared/tron-address.ts";

Deno.test("TRON address derivation removes the 04 public-key prefix", () => {
  const publicKey = "045f81956d5826bad7d30daed2b5c8c98e72046c1ec8323da336445476183fb7ca54ba511b8b782bc5085962412e8b9879496e3b60bebee7c36987d1d5848b9a50";
  const expected = "TDp4x8kCJ6aHz8wnqZgkaVQAm2ajH1og3L";
  const withPrefix = tronAddressFromPublicKey(publicKey);
  const withoutPrefix = tronAddressFromPublicKey(publicKey.slice(2));

  if (withPrefix !== expected) throw new Error("Unexpected TRON address for official test vector: " + withPrefix);
  if (withoutPrefix !== expected) throw new Error("Address differs when the 04 prefix is omitted");
  const legacyBug = legacyBuggyTronAddressFromPublicKey(publicKey);
  if (legacyBug === expected) throw new Error("Legacy 65-byte hashing unexpectedly matched the canonical TRON address");
});

Deno.test("TRON address derivation rejects malformed public keys", () => {
  let threw = false;
  try {
    tronAddressFromPublicKey("0x04abcd");
  } catch {
    threw = true;
  }
  if (!threw) throw new Error("Malformed public key was accepted");
});
