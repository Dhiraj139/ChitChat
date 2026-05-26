import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* ──────────────────────────────────────────────────────────────────────
 *  Mocks.
 *
 *  ``backend-api`` is imported by useAuth's ``updateStatus`` /
 *  ``hydrateFromServer`` actions. Mock the two functions it uses so
 *  tests can drive specific server responses.
 *
 *  ``./push`` is imported by signOut to unsubscribe. Stub it.
 *
 *  ``./realtime`` is imported indirectly via useAuth's publish() call
 *  on profile updates. Stub it to capture wire envelopes.
 *
 *  ``fetch`` is replaced per-test for verifyOtp / refresh / logout
 *  flows.
 * ────────────────────────────────────────────────────────────────── */

vi.mock("../lib/backend-api.js", () => ({
  updateMyStatus: vi.fn(async () => null),
  fetchMyProfile: vi.fn(async () => null),
}));
vi.mock("../lib/push.js", () => ({
  unsubscribeFromPush: vi.fn(async () => {}),
}));
vi.mock("../lib/realtime.js", () => ({
  publish: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  subscribe: vi.fn(() => () => {}),
  subscribePresence: vi.fn(),
  searchByUserId: vi.fn(async () => null),
}));

import { STATIC_OTP, useAuth } from "./useAuth.js";
import * as backendApi from "../lib/backend-api.js";
import * as pushLib from "../lib/push.js";
import { publish } from "../lib/realtime.js";

function resetStore() {
  if (typeof window !== "undefined") window.localStorage.clear();
  useAuth.setState({
    phase: "idle",
    pendingPhone: null,
    me: null,
    accessToken: null,
    refreshToken: null,
    accessExpiresAt: 0,
  });
}

function mockFetch(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  vi.spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
});
afterEach(() => {
  resetStore();
});

/* ──────────────────────────────────────────────────────────────────────
 *  requestOtp
 * ────────────────────────────────────────────────────────────────── */

describe("requestOtp", () => {
  it("rejects an invalid phone shape", async () => {
    const r = await useAuth.getState().requestOtp("abc");
    expect(r).toEqual({ ok: false, error: expect.stringContaining("valid phone") });
    expect(useAuth.getState().phase).toBe("idle");
  });

  it("transitions to 'otp' phase on a valid phone", async () => {
    const r = await useAuth.getState().requestOtp("+919876543210");
    expect(r.ok).toBe(true);
    expect(useAuth.getState().phase).toBe("otp");
    expect(useAuth.getState().pendingPhone).toBe("+919876543210");
  });

  it("normalizes formatted phone input", async () => {
    await useAuth.getState().requestOtp("+91 98765 43210");
    expect(useAuth.getState().pendingPhone).toBe("+919876543210");
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  verifyOtp
 * ────────────────────────────────────────────────────────────────── */

describe("verifyOtp", () => {
  beforeEach(async () => {
    await useAuth.getState().requestOtp("+919876543210");
  });

  it("rejects a non-4-digit code", async () => {
    const r = await useAuth.getState().verifyOtp("abc");
    expect(r).toEqual({ ok: false, error: "OTP must be 4 digits." });
  });

  it("stores tokens on successful server response", async () => {
    mockFetch(async () =>
      jsonResponse({
        token: "ACCESS",
        refreshToken: "REFRESH",
        expiresIn: 900,
      }),
    );
    const r = await useAuth.getState().verifyOtp(STATIC_OTP);
    expect(r.ok).toBe(true);
    expect(useAuth.getState().accessToken).toBe("ACCESS");
    expect(useAuth.getState().refreshToken).toBe("REFRESH");
    expect(useAuth.getState().phase).toBe("profile"); // no existing profile cached
  });

  it("returns error on 401 from server (wrong code)", async () => {
    mockFetch(async () => jsonResponse({ error: "wrong code" }, 401));
    const r = await useAuth.getState().verifyOtp("0000");
    expect(r).toEqual({ ok: false, error: "Wrong code." });
  });

  it("falls back to local STATIC_OTP check on network failure", async () => {
    mockFetch(async () => {
      throw new Error("offline");
    });
    const r = await useAuth.getState().verifyOtp(STATIC_OTP);
    expect(r.ok).toBe(true);
    // No tokens were issued, but the phase moved forward.
    expect(useAuth.getState().accessToken).toBeNull();
    expect(useAuth.getState().phase).toBe("profile");
  });

  it("rejects wrong codes on network failure (no local backdoor)", async () => {
    mockFetch(async () => {
      throw new Error("offline");
    });
    const r = await useAuth.getState().verifyOtp("0000");
    expect(r).toEqual({ ok: false, error: "Wrong code." });
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  completeProfile + updateProfile
 * ────────────────────────────────────────────────────────────────── */

describe("completeProfile", () => {
  beforeEach(() => {
    useAuth.setState({ pendingPhone: "+91111", phase: "profile" });
  });

  it("creates the User and transitions to signed-in", () => {
    useAuth.getState().completeProfile("alice", "Alice");
    expect(useAuth.getState().phase).toBe("signed-in");
    expect(useAuth.getState().me?.userId).toBe("alice");
    expect(useAuth.getState().me?.displayName).toBe("Alice");
  });

  it("no-ops on empty inputs", () => {
    useAuth.getState().completeProfile("", "");
    expect(useAuth.getState().phase).toBe("profile");
    expect(useAuth.getState().me).toBeNull();
  });
});

describe("updateProfile", () => {
  beforeEach(() => {
    useAuth.setState({ pendingPhone: "+91222", phase: "profile" });
    useAuth.getState().completeProfile("bob", "Bob");
  });

  it("publishes a register envelope with the new fields", () => {
    useAuth.getState().updateProfile({ displayName: "Bob Smith" });
    expect(useAuth.getState().me?.displayName).toBe("Bob Smith");
    const envs = (publish as unknown as { mock: { calls: [{ kind: string; profile?: unknown }][] } }).mock.calls;
    const last = envs[envs.length - 1]?.[0];
    expect(last?.kind).toBe("register");
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  refreshAccessToken
 * ────────────────────────────────────────────────────────────────── */

describe("refreshAccessToken", () => {
  beforeEach(() => {
    useAuth.setState({
      phase: "signed-in",
      refreshToken: "OLD_REFRESH",
      accessToken: "OLD_ACCESS",
    });
  });

  it("stores a fresh access token on success", async () => {
    mockFetch(async () => jsonResponse({ token: "NEW_ACCESS", expiresIn: 900 }));
    const r = await useAuth.getState().refreshAccessToken();
    expect(r).toBe("NEW_ACCESS");
    expect(useAuth.getState().accessToken).toBe("NEW_ACCESS");
  });

  it("clears tokens on server rejection", async () => {
    mockFetch(async () => jsonResponse({ error: "expired" }, 401));
    const r = await useAuth.getState().refreshAccessToken();
    expect(r).toBeNull();
    expect(useAuth.getState().accessToken).toBeNull();
    expect(useAuth.getState().refreshToken).toBeNull();
  });

  it("returns null when no refresh token exists", async () => {
    useAuth.setState({ refreshToken: null });
    const r = await useAuth.getState().refreshAccessToken();
    expect(r).toBeNull();
  });

  it("returns null on network failure without clobbering tokens", async () => {
    mockFetch(async () => {
      throw new Error("offline");
    });
    const r = await useAuth.getState().refreshAccessToken();
    expect(r).toBeNull();
    // Existing tokens are preserved — the caller can decide whether to
    // force re-signin.
    expect(useAuth.getState().refreshToken).toBe("OLD_REFRESH");
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  updateStatus
 * ────────────────────────────────────────────────────────────────── */

describe("updateStatus", () => {
  beforeEach(() => {
    useAuth.setState({ pendingPhone: "+91333", phase: "profile" });
    useAuth.getState().completeProfile("carol", "Carol");
  });

  it("POSTs the status, updates local me, and publishes register", async () => {
    vi.mocked(backendApi.updateMyStatus).mockResolvedValueOnce("hello");
    const r = await useAuth.getState().updateStatus("hello");
    expect(r).toBe("hello");
    expect(useAuth.getState().me?.status).toBe("hello");
    const envs = (publish as unknown as { mock: { calls: [{ kind: string }][] } }).mock.calls;
    const last = envs[envs.length - 1]?.[0];
    expect(last?.kind).toBe("register");
  });

  it("preserves status on network failure for non-empty input", async () => {
    useAuth.setState({ me: { ...useAuth.getState().me!, status: "old" } });
    vi.mocked(backendApi.updateMyStatus).mockResolvedValueOnce(null);
    const r = await useAuth.getState().updateStatus("attempted-new");
    expect(r).toBeNull();
    expect(useAuth.getState().me?.status).toBe("old");
  });

  it("clears the status when given empty input", async () => {
    useAuth.setState({ me: { ...useAuth.getState().me!, status: "to-be-cleared" } });
    vi.mocked(backendApi.updateMyStatus).mockResolvedValueOnce(null);
    const r = await useAuth.getState().updateStatus("   ");
    expect(r).toBeNull();
    expect(useAuth.getState().me?.status).toBeNull();
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  hydrateFromServer
 * ────────────────────────────────────────────────────────────────── */

describe("hydrateFromServer", () => {
  beforeEach(() => {
    useAuth.setState({ pendingPhone: "+91444", phase: "profile" });
    useAuth.getState().completeProfile("dave", "Dave");
  });

  it("merges the server profile into local me", async () => {
    vi.mocked(backendApi.fetchMyProfile).mockResolvedValueOnce({
      phone: useAuth.getState().me?.phone ?? "+91444",
      userId: "dave",
      displayName: "Dave",
      avatarSeed: "dave-seed",
      status: "🚀 launching",
      statusUpdatedAt: 0,
    });
    await useAuth.getState().hydrateFromServer();
    expect(useAuth.getState().me?.status).toBe("🚀 launching");
  });

  it("is a no-op when the server returns null", async () => {
    const before = useAuth.getState().me;
    vi.mocked(backendApi.fetchMyProfile).mockResolvedValueOnce(null);
    await useAuth.getState().hydrateFromServer();
    expect(useAuth.getState().me).toEqual(before);
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  signOut
 * ────────────────────────────────────────────────────────────────── */

describe("signOut", () => {
  beforeEach(() => {
    useAuth.setState({
      pendingPhone: "+91555",
      phase: "signed-in",
      accessToken: "ACCESS",
      refreshToken: "REFRESH",
      accessExpiresAt: Date.now() + 60_000,
    });
    useAuth.getState().completeProfile("eve", "Eve");
  });

  it("resets all auth state to idle", () => {
    mockFetch(async () => jsonResponse({ ok: true }));
    useAuth.getState().signOut();
    expect(useAuth.getState().phase).toBe("idle");
    expect(useAuth.getState().me).toBeNull();
    expect(useAuth.getState().accessToken).toBeNull();
    expect(useAuth.getState().refreshToken).toBeNull();
  });

  it("calls unsubscribeFromPush so the device stops receiving push", () => {
    mockFetch(async () => jsonResponse({ ok: true }));
    useAuth.getState().signOut();
    expect(pushLib.unsubscribeFromPush).toHaveBeenCalled();
  });

  it("POSTs a logout to revoke the refresh token", () => {
    const fetchSpy = vi.fn(async () => jsonResponse({ ok: true })) as unknown as typeof fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(fetchSpy);
    useAuth.getState().signOut();
    // The fetch is fire-and-forget; we just assert it was called with
    // the logout endpoint.
    const calls = (fetchSpy as unknown as { mock: { calls: [string, RequestInit?][] } }).mock.calls;
    const logoutCall = calls.find((c) => c[0].endsWith("/logout"));
    expect(logoutCall).toBeDefined();
  });
});
