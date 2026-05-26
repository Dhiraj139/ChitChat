/**
 * Web Push delivery — VAPID JWT signer + push-service POST.
 *
 * RFC 8030 (Web Push) + RFC 8292 (VAPID).
 *
 * Phase 5 sends payload-less pushes: the service worker just fires a
 * generic "New message" notification because we don't encrypt the
 * payload. That keeps this file tiny (no aes128gcm needed) and the
 * UX is still "your phone buzzes when someone messages you, click to
 * open ChitChat". A future phase can swap ``sendPush`` to include an
 * encrypted JSON payload with sender + preview.
 *
 * Key format:
 *   ``VAPID_PUBLIC_KEY``   = base64url(65 bytes: 0x04 || X(32) || Y(32))
 *   ``VAPID_PRIVATE_KEY``  = base64url(32 bytes: d-scalar)
 *
 * The format mirrors what ``scripts/generate-vapid.mjs`` emits.
 *
 * Web Crypto only — runs unmodified in CF Workers / Browsers / Deno.
 */

/* ──────────────────────────────────────────────────────────────────
 * base64url helpers (kept local so this file has no deps)
 * ────────────────────────────────────────────────────────────────── */

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function textToBase64Url(s: string): string {
  return bytesToBase64Url(new TextEncoder().encode(s));
}

/* ──────────────────────────────────────────────────────────────────
 * VAPID key import
 *
 * The public key arrives as a 65-byte uncompressed P-256 point
 * (0x04 || X || Y). The private key arrives as the 32-byte d-scalar.
 * Web Crypto won't accept either raw form for ECDSA — we have to
 * assemble a JWK by hand and importKey('jwk'). The result is a
 * non-extractable signing key cached for the lifetime of the worker.
 * ────────────────────────────────────────────────────────────────── */

interface VapidKeys {
  privateKey: CryptoKey;
  publicKeyBase64Url: string;
}

const keyCache = new Map<string, Promise<VapidKeys>>();

/** Resolve the VAPID key pair. Memoised so we don't re-import on every
 *  push. */
export function importVapidKeys(
  publicKeyBase64Url: string,
  privateKeyBase64Url: string,
): Promise<VapidKeys> {
  const cacheKey = `${publicKeyBase64Url}:${privateKeyBase64Url}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const p = (async () => {
    const pubBytes = base64UrlToBytes(publicKeyBase64Url);
    if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
      throw new Error("VAPID public key must be a 65-byte uncompressed P-256 point");
    }
    const privBytes = base64UrlToBytes(privateKeyBase64Url);
    if (privBytes.length !== 32) {
      throw new Error("VAPID private key must be a 32-byte d-scalar");
    }
    const jwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      x: bytesToBase64Url(pubBytes.slice(1, 33)),
      y: bytesToBase64Url(pubBytes.slice(33, 65)),
      d: bytesToBase64Url(privBytes),
      ext: false,
    };
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    return { privateKey, publicKeyBase64Url };
  })();
  keyCache.set(cacheKey, p);
  return p;
}

/* ──────────────────────────────────────────────────────────────────
 * VAPID JWT sign
 *
 * Header: { "typ":"JWT","alg":"ES256" }
 * Payload: { aud:<push origin>, exp:<unix sec>, sub:"mailto:..." }
 * Signature: ECDSA P-256 / SHA-256 over header.payload, raw r||s (64
 *            bytes) — NOT DER. Web Crypto returns raw r||s by default.
 * ────────────────────────────────────────────────────────────────── */

async function signVapidJwt(
  privateKey: CryptoKey,
  audience: string,
  subject: string,
  ttlSeconds = 12 * 60 * 60, // 12h — push services reject >24h
): Promise<string> {
  const header = textToBase64Url(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const payload = textToBase64Url(
    JSON.stringify({
      aud: audience,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
      sub: subject,
    }),
  );
  const data = `${header}.${payload}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      privateKey,
      new TextEncoder().encode(data),
    ),
  );
  return `${data}.${bytesToBase64Url(sig)}`;
}

/* ──────────────────────────────────────────────────────────────────
 * sendPush — POST to the subscription endpoint
 * ────────────────────────────────────────────────────────────────── */

export type PushResult =
  | { ok: true; status: number }
  | { ok: false; gone: true; status: number }
  | { ok: false; gone: false; status: number };

/**
 * Deliver a payload-less push to one subscription.
 *
 *   - 201 / 200 → ``{ok:true}``
 *   - 404 / 410 → ``{ok:false, gone:true}`` (caller should delete the row)
 *   - anything else → ``{ok:false, gone:false}`` (caller can log / retry)
 *
 * ``vapidSubject`` is what the push service uses to contact the operator
 * if the subscription misbehaves — must be a ``mailto:`` URL or an https
 * URL pointing at your domain. We default to ``mailto:admin@chitchat.example``
 * but the deployment should override via env.
 */
export async function sendPush(
  endpoint: string,
  vapidPublicKey: string,
  vapidPrivateKey: string,
  vapidSubject: string,
): Promise<PushResult> {
  const keys = await importVapidKeys(vapidPublicKey, vapidPrivateKey);
  // The audience is the endpoint's origin (scheme://host) — NOT the
  // full URL. RFC 8292 §2.
  const aud = new URL(endpoint).origin;
  const jwt = await signVapidJwt(keys.privateKey, aud, vapidSubject);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `vapid t=${jwt},k=${keys.publicKeyBase64Url}`,
        TTL: "60",
        // No Content-Length here — fetch sets it to 0 automatically
        // for empty bodies.
      },
    });
  } catch {
    // Network failure — treat as transient.
    return { ok: false, gone: false, status: 0 };
  }
  if (res.status === 201 || res.status === 200 || res.status === 204) {
    return { ok: true, status: res.status };
  }
  if (res.status === 404 || res.status === 410) {
    return { ok: false, gone: true, status: res.status };
  }
  return { ok: false, gone: false, status: res.status };
}
