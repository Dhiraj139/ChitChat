#!/usr/bin/env node
/**
 * Phase 5 — VAPID key generator.
 *
 *   node scripts/generate-vapid.mjs
 *
 * Generates a single ECDSA P-256 key pair, prints both halves in the
 * base64url format ``party/push.ts`` expects, and tells you exactly
 * where each value belongs.
 *
 * RUN ONCE. Rotating these keys invalidates every existing browser
 * subscription — every user has to re-enable notifications.
 */

import { generateKeyPairSync } from "node:crypto";

const { publicKey, privateKey } = generateKeyPairSync("ec", {
  namedCurve: "P-256",
});

// Public key → 65 bytes uncompressed (0x04 || X || Y), base64url.
const pubJwk = publicKey.export({ format: "jwk" });
const pubBytes = new Uint8Array(65);
pubBytes[0] = 0x04;
pubBytes.set(b64urlDecode(pubJwk.x), 1);
pubBytes.set(b64urlDecode(pubJwk.y), 33);

// Private key → 32-byte d scalar, base64url.
const privJwk = privateKey.export({ format: "jwk" });
const privBytes = b64urlDecode(privJwk.d);

const VAPID_PUBLIC_KEY = b64urlEncode(pubBytes);
const VAPID_PRIVATE_KEY = b64urlEncode(privBytes);

console.log("");
console.log("─".repeat(72));
console.log("Generated VAPID key pair. Save these somewhere safe — see below.");
console.log("─".repeat(72));
console.log("");
console.log("VAPID_PUBLIC_KEY  =", VAPID_PUBLIC_KEY);
console.log("VAPID_PRIVATE_KEY =", VAPID_PRIVATE_KEY);
console.log("");
console.log("Push both halves to the PartyKit server, plus a contact subject:");
console.log("");
console.log(`  npx partykit env add VAPID_PUBLIC_KEY    # paste ${VAPID_PUBLIC_KEY}`);
console.log(`  npx partykit env add VAPID_PRIVATE_KEY   # paste ${VAPID_PRIVATE_KEY}`);
console.log("  npx partykit env add VAPID_SUBJECT       # paste mailto:you@yourdomain.com");
console.log("");
console.log(
  "The client pulls the public key from /api/push/public-key, so it does NOT\n" +
    "need to be duplicated into .env.local.\n\n" +
    "Once those land on the server, restart ``partykit dev`` (or redeploy)\n" +
    "and Settings → Enable notifications will subscribe successfully.",
);
console.log("");

function b64urlEncode(bytes) {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
function b64urlDecode(s) {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/") + pad, "base64");
}
