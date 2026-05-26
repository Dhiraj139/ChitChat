import { describe, expect, it } from "vitest";
import { importVapidKeys } from "./push.js";

/** Generate a fresh P-256 keypair via Web Crypto and export it in the
 *  format ``importVapidKeys`` expects (base64url uncompressed public,
 *  base64url raw d for private). Used so the test doesn't depend on a
 *  pre-baked fixture. */
async function makeKeyPair(): Promise<{
  publicKeyB64Url: string;
  privateKeyB64Url: string;
}> {
  const pair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const jwkPub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  const jwkPriv = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  // Assemble the 65-byte uncompressed point: 0x04 || X || Y
  const x = b64UrlDecode(jwkPub.x ?? "");
  const y = b64UrlDecode(jwkPub.y ?? "");
  const pub = new Uint8Array(65);
  pub[0] = 0x04;
  pub.set(x, 1);
  pub.set(y, 33);
  return {
    publicKeyB64Url: b64UrlEncode(pub),
    privateKeyB64Url: jwkPriv.d ?? "",
  };
}

function b64UrlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64UrlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

describe("importVapidKeys", () => {
  it("imports a valid P-256 keypair", async () => {
    const { publicKeyB64Url, privateKeyB64Url } = await makeKeyPair();
    const keys = await importVapidKeys(publicKeyB64Url, privateKeyB64Url);
    expect(keys.publicKeyBase64Url).toBe(publicKeyB64Url);
    // The CryptoKey type should be usable for ECDSA signing.
    expect(keys.privateKey.type).toBe("private");
    expect(keys.privateKey.algorithm.name).toBe("ECDSA");
  });

  it("memoises the import per key pair", async () => {
    const { publicKeyB64Url, privateKeyB64Url } = await makeKeyPair();
    const a = await importVapidKeys(publicKeyB64Url, privateKeyB64Url);
    const b = await importVapidKeys(publicKeyB64Url, privateKeyB64Url);
    expect(a.privateKey).toBe(b.privateKey);
  });

  it("rejects a public key that isn't 65 bytes uncompressed", async () => {
    const { privateKeyB64Url } = await makeKeyPair();
    // 64 bytes, no 0x04 prefix
    const bad = b64UrlEncode(new Uint8Array(64));
    await expect(importVapidKeys(bad, privateKeyB64Url)).rejects.toThrow(
      /uncompressed P-256/,
    );
  });

  it("rejects a private key that isn't 32 bytes", async () => {
    const { publicKeyB64Url } = await makeKeyPair();
    const bad = b64UrlEncode(new Uint8Array(16));
    await expect(importVapidKeys(publicKeyB64Url, bad)).rejects.toThrow(
      /32-byte d-scalar/,
    );
  });

  it("can ECDSA-sign with the imported private key", async () => {
    const { publicKeyB64Url, privateKeyB64Url } = await makeKeyPair();
    const { privateKey } = await importVapidKeys(publicKeyB64Url, privateKeyB64Url);
    const sig = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      new TextEncoder().encode("hello"),
    );
    // ES256 is 64 bytes raw r||s. Web Crypto returns the raw form.
    expect(new Uint8Array(sig).length).toBe(64);
  });
});
