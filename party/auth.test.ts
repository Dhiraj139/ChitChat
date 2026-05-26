import { describe, expect, it } from "vitest";
import {
  JwtError,
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from "./auth.js";

const SECRET = "test-secret-at-least-sixteen-chars-long-xxxxxxxxxxxxxxxx";

describe("signAccessToken / verifyAccessToken", () => {
  it("issues a token that verifies cleanly", async () => {
    const token = await signAccessToken("+91111", SECRET);
    expect(token.split(".")).toHaveLength(3);
    const payload = await verifyAccessToken(token, SECRET);
    expect(payload.sub).toBe("+91111");
    expect(payload.kind).toBe("access");
    expect(payload.exp).toBeGreaterThan(payload.iat);
  });

  it("rejects a tampered payload (signature fail)", async () => {
    const token = await signAccessToken("+91111", SECRET);
    const [h, , s] = token.split(".") as [string, string, string];
    // Forge a payload claiming a different phone but keep the original sig.
    const tampered = `${h}.${btoa('{"sub":"+91999","iat":1,"exp":99999999999,"kind":"access"}').replace(/=+$/, "")}.${s}`;
    await expect(verifyAccessToken(tampered, SECRET)).rejects.toBeInstanceOf(JwtError);
  });

  it("rejects with the wrong secret", async () => {
    const token = await signAccessToken("+91111", SECRET);
    await expect(verifyAccessToken(token, "wrong-secret-also-long-enough-x")).rejects.toBeInstanceOf(
      JwtError,
    );
  });

  it("rejects a malformed token", async () => {
    await expect(verifyAccessToken("not-a-jwt", SECRET)).rejects.toBeInstanceOf(JwtError);
    await expect(verifyAccessToken("a.b", SECRET)).rejects.toBeInstanceOf(JwtError);
  });

  it("rejects an expired token", async () => {
    // Sign with a past iat/exp by hand-rolling the payload — the helper
    // always issues 15-min-future tokens, so this is the only way to
    // exercise the expired branch.
    const header = btoa('{"alg":"HS256","typ":"JWT"}').replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const body = btoa('{"sub":"+91111","iat":1,"exp":2,"kind":"access"}')
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const data = `${header}.${body}`;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)),
    );
    let bin = "";
    for (let i = 0; i < sig.length; i++) bin += String.fromCharCode(sig[i]!);
    const sigB64 = btoa(bin).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const expired = `${data}.${sigB64}`;
    await expect(verifyAccessToken(expired, SECRET)).rejects.toMatchObject({
      reason: "expired",
    });
  });

  it("refuses a short secret", async () => {
    await expect(signAccessToken("+91111", "short")).rejects.toThrow(/secret too short/);
  });
});

describe("refresh tokens", () => {
  it("generates a 64-char hex token", () => {
    const t = generateRefreshToken();
    expect(t).toHaveLength(64);
    expect(/^[0-9a-f]+$/.test(t)).toBe(true);
  });

  it("hash is deterministic + 64 hex chars (SHA-256)", async () => {
    const t = "fixed-input";
    const h1 = await hashRefreshToken(t);
    const h2 = await hashRefreshToken(t);
    expect(h1).toBe(h2);
    expect(h1).toHaveLength(64);
  });

  it("different inputs yield different hashes", async () => {
    const a = await hashRefreshToken("a");
    const b = await hashRefreshToken("b");
    expect(a).not.toBe(b);
  });
});
