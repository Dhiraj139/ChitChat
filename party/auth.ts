/**
 * JWT sign + verify, HMAC-SHA256 (HS256). Web Crypto only — no
 * dependency on ``jose`` or Node crypto so it ships clean in any
 * Worker runtime.
 *
 * Token shape:
 *   header   = { "alg": "HS256", "typ": "JWT" }
 *   payload  = { sub: <phone>, iat: <unix-sec>, exp: <unix-sec>, kind: "access" }
 *   signature = base64url(HMAC-SHA256(secret, base64url(header) + "." + base64url(payload)))
 *
 * Refresh tokens are NOT JWTs — they're opaque 32-byte random strings
 * stored hashed in the ``sessions`` table. See ``sessions-repo.ts``.
 *
 * The exported surface is two pure-async functions; both throw on
 * structural / signature failures so callers can ``catch`` and
 * 401 in one place.
 */

/** ms-resolution timestamp in seconds-since-epoch (JWT convention). */
function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

const ACCESS_TTL_SEC = 15 * 60; // 15 minutes

export interface AccessPayload {
  /** Phone number — the canonical identity. */
  sub: string;
  /** issued-at unix seconds */
  iat: number;
  /** expires unix seconds */
  exp: number;
  /** Tag so verify() can refuse refresh tokens used as access tokens. */
  kind: "access";
}

/* ──────────────────────────────────────────────────────────────────
 * base64url helpers
 * ────────────────────────────────────────────────────────────────── */

function bytesToBase64Url(bytes: Uint8Array): string {
  // Workers / Browsers both have ``btoa`` for binary-string → base64.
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

function base64UrlToText(s: string): string {
  return new TextDecoder().decode(base64UrlToBytes(s));
}

/* ──────────────────────────────────────────────────────────────────
 * HMAC key import (cached per secret)
 * ────────────────────────────────────────────────────────────────── */

const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let p = keyCache.get(secret);
  if (p) return p;
  p = crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  keyCache.set(secret, p);
  return p;
}

/* ──────────────────────────────────────────────────────────────────
 * sign + verify
 * ────────────────────────────────────────────────────────────────── */

export async function signAccessToken(phone: string, secret: string): Promise<string> {
  if (!secret || secret.length < 16) {
    throw new Error("JWT secret too short — minimum 16 chars");
  }
  const iat = nowSec();
  const payload: AccessPayload = {
    sub: phone,
    iat,
    exp: iat + ACCESS_TTL_SEC,
    kind: "access",
  };
  const header = textToBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = textToBase64Url(JSON.stringify(payload));
  const data = `${header}.${body}`;
  const key = await importKey(secret);
  const sigBytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)),
  );
  return `${data}.${bytesToBase64Url(sigBytes)}`;
}

export class JwtError extends Error {
  constructor(
    readonly reason: "malformed" | "bad-signature" | "expired" | "wrong-kind",
  ) {
    super(reason);
    this.name = "JwtError";
  }
}

/** Verify an access token. Returns the payload on success, throws
 *  ``JwtError`` on any failure (malformed / bad sig / expired / wrong
 *  kind). Callers map ``JwtError`` → 401 in one spot. */
export async function verifyAccessToken(
  token: string,
  secret: string,
): Promise<AccessPayload> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new JwtError("malformed");
  const [header, body, sig] = parts;
  if (!header || !body || !sig) throw new JwtError("malformed");

  // Signature check.
  const key = await importKey(secret);
  const ok = await crypto.subtle.verify(
    "HMAC",
    key,
    base64UrlToBytes(sig),
    new TextEncoder().encode(`${header}.${body}`),
  );
  if (!ok) throw new JwtError("bad-signature");

  // Payload parse + tag check + TTL.
  let parsed: unknown;
  try {
    parsed = JSON.parse(base64UrlToText(body));
  } catch {
    throw new JwtError("malformed");
  }
  if (!isAccessPayload(parsed)) throw new JwtError("wrong-kind");
  if (parsed.exp < nowSec()) throw new JwtError("expired");
  return parsed;
}

function isAccessPayload(v: unknown): v is AccessPayload {
  if (!v || typeof v !== "object") return false;
  const p = v as Partial<AccessPayload>;
  return (
    typeof p.sub === "string" &&
    typeof p.iat === "number" &&
    typeof p.exp === "number" &&
    p.kind === "access"
  );
}

/* ──────────────────────────────────────────────────────────────────
 * Refresh-token helpers (opaque, hashed in DB)
 * ────────────────────────────────────────────────────────────────── */

/** Generate a 32-byte random refresh token, hex-encoded. */
export function generateRefreshToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** SHA-256 of the refresh token, hex-encoded. The hash is what we
 *  store in the DB; the raw token only lives in the client. */
export async function hashRefreshToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const bytes = new Uint8Array(digest);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
