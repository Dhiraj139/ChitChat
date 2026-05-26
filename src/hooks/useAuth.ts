/**
 * Auth store — phone + OTP + userId flow.
 *
 * Phases:
 *   "idle"      → no phone entered (show <PhoneLogin />)
 *   "otp"       → phone submitted, awaiting OTP (show <OtpVerify />)
 *   "profile"   → OTP verified, but no userId/name yet (show <ProfileSetup />)
 *   "signed-in" → fully authenticated, app shell
 *
 * The OTP is **statically pinned to ``8520``** (per product requirement
 * — easy demo password, but nobody bumbling in can guess from the
 * mock-mode). Wire a real provider (Twilio Verify, MessageBird) at
 * ``verifyOtp`` if you ever ship to actual users.
 *
 * ``userId`` is the searchable handle (separate from ``phone``). It is
 * captured during profile setup and validated server-side for uniqueness
 * via the realtime registry — see ``src/lib/realtime.ts``.
 */

import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";
import { unsubscribeFromPush } from "../lib/push.js";
import { publish } from "../lib/realtime.js";
import type { User, UserId } from "../types.js";
import { normalizePhone } from "../lib/utils.js";

// ``backend-api`` and ``./push`` both import from this module, so to
// avoid the circular eager binding (which silently bypasses test
// mocks), we resolve them lazily at call time.
async function backendApi() {
  return import("../lib/backend-api.js");
}

export const STATIC_OTP = "8520";

export type AuthPhase = "idle" | "otp" | "profile" | "signed-in";

interface AuthState {
  phase: AuthPhase;
  pendingPhone: string | null;
  me: User | null;
  /** Server-issued access JWT. Short-lived (~15 min); silently
   *  refreshed via the refresh token when ``backend-api`` gets a 401.
   *  ``null`` for legacy sessions that pre-date Phase 3. */
  accessToken: string | null;
  /** Opaque refresh token. Used to obtain new access tokens. */
  refreshToken: string | null;
  /** ms-epoch when the access token expires. */
  accessExpiresAt: number;

  requestOtp: (phone: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  verifyOtp: (code: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  completeProfile: (userId: UserId, displayName: string) => void;
  updateProfile: (patch: { displayName?: string; userId?: UserId }) => void;
  /** Phase 6 — update the user's status text. POSTs to the server,
   *  echoes the clamped result locally, and re-publishes the register
   *  envelope so connected peers see the new status. */
  updateStatus: (status: string) => Promise<string | null>;
  /** Pull the server's current profile (status + name + handle) into
   *  the local store. Called after sign-in so a clean install picks up
   *  any status set on another device. */
  hydrateFromServer: () => Promise<void>;
  /** Called by backend-api on 401 to swap the refresh token for a
   *  fresh access token. Returns the new token, or null if refresh
   *  failed (caller forces re-signin in that case). */
  refreshAccessToken: () => Promise<string | null>;
  signOut: () => void;
}

const VALID_PHONE_RE = /^\+?\d{7,15}$/;

/** PartyKit host — matches the realtime layer. */
const PARTY_HOST =
  (import.meta.env.VITE_PARTY_HOST as string | undefined) ?? "127.0.0.1:1999";

function authApiBase(): string {
  const scheme =
    typeof window !== "undefined" && window.location.protocol === "https:" ? "https" : "http";
  return `${scheme}://${PARTY_HOST}/parties/main/main/api/auth`;
}

export const useAuth = create<AuthState>()(
  persist(
    (set, get) => ({
      phase: "idle",
      pendingPhone: null,
      me: null,
      accessToken: null,
      refreshToken: null,
      accessExpiresAt: 0,

      requestOtp: async (raw) => {
        const phone = normalizePhone(raw);
        if (!VALID_PHONE_RE.test(phone)) {
          return { ok: false, error: "Enter a valid phone (7–15 digits, optional +)." };
        }
        await new Promise((r) => setTimeout(r, 350));
        set({ phase: "otp", pendingPhone: phone });
        return { ok: true };
      },

      verifyOtp: async (code) => {
        const trimmed = code.trim();
        if (!/^\d{4}$/.test(trimmed)) {
          return { ok: false, error: "OTP must be 4 digits." };
        }
        const { pendingPhone } = get();
        if (!pendingPhone) {
          return { ok: false, error: "Session expired — start over." };
        }

        // Exchange the OTP for an access + refresh token via the
        // Worker. The Worker still validates against STATIC_OTP in
        // dev. When the backend isn't reachable, fall back to local
        // verification so the in-tab demo flow keeps working.
        try {
          const res = await fetch(`${authApiBase()}/verify-otp`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ phone: pendingPhone, otp: trimmed }),
          });
          if (res.status === 401) {
            return { ok: false, error: "Wrong code." };
          }
          if (!res.ok) {
            // Server reachable but errored — fall back to local check.
            if (trimmed !== STATIC_OTP) {
              return { ok: false, error: "Wrong code." };
            }
          } else {
            const body = (await res.json()) as {
              token: string;
              refreshToken: string;
              expiresIn: number;
            };
            set({
              accessToken: body.token,
              refreshToken: body.refreshToken,
              accessExpiresAt: Date.now() + body.expiresIn * 1000,
            });
          }
        } catch {
          // Network failure / backend offline — fall back to local-
          // only verification so the demo doesn't require a running
          // PartyKit instance.
          if (trimmed !== STATIC_OTP) {
            return { ok: false, error: "Wrong code." };
          }
        }

        const existingProfile = readProfileForPhone(pendingPhone);
        if (existingProfile) {
          set({ phase: "signed-in", me: existingProfile });
        } else {
          set({ phase: "profile" });
        }
        return { ok: true };
      },

      refreshAccessToken: async () => {
        const { refreshToken } = get();
        if (!refreshToken) return null;
        try {
          const res = await fetch(`${authApiBase()}/refresh`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken }),
          });
          if (!res.ok) {
            // Refresh failed — force re-signin.
            set({
              accessToken: null,
              refreshToken: null,
              accessExpiresAt: 0,
            });
            return null;
          }
          const body = (await res.json()) as { token: string; expiresIn: number };
          set({
            accessToken: body.token,
            accessExpiresAt: Date.now() + body.expiresIn * 1000,
          });
          return body.token;
        } catch {
          return null;
        }
      },

      completeProfile: (userId, displayName) => {
        const name = displayName.trim();
        const uid = userId.trim().toLowerCase();
        if (!name || !uid) return;
        const { pendingPhone } = get();
        if (!pendingPhone) return;
        const me: User = {
          phone: pendingPhone,
          userId: uid,
          displayName: name,
          avatarSeed: nanoid(8),
          createdAt: Date.now(),
        };
        writeProfileForPhone(pendingPhone, me);
        set({ phase: "signed-in", me });
      },

      updateProfile: (patch) => {
        const { me } = get();
        if (!me) return;
        const nextName = patch.displayName?.trim() ?? me.displayName;
        const nextId = patch.userId?.trim().toLowerCase() ?? me.userId;
        if (!nextName || !nextId) return;
        const next: User = { ...me, displayName: nextName, userId: nextId };
        writeProfileForPhone(me.phone, next);
        set({ me: next });
        // Tell the server registry immediately so peer searches see the
        // new userId without waiting for a reconnect.
        publish({
          kind: "register",
          profile: {
            phone: next.phone,
            userId: next.userId,
            displayName: next.displayName,
            avatarSeed: next.avatarSeed,
            status: next.status,
          },
        });
      },

      updateStatus: async (raw) => {
        const { me } = get();
        if (!me) return null;
        const { updateMyStatus } = await backendApi();
        const stored = await updateMyStatus(raw);
        if (stored === null && raw.trim() !== "") {
          // Network / 4xx — keep the old status so we don't lie about
          // what the server holds.
          return null;
        }
        const next: User = { ...me, status: stored };
        writeProfileForPhone(me.phone, next);
        set({ me: next });
        // Republish so connected peers' senderProfile cache updates
        // immediately rather than waiting for the next outbound message.
        publish({
          kind: "register",
          profile: {
            phone: next.phone,
            userId: next.userId,
            displayName: next.displayName,
            avatarSeed: next.avatarSeed,
            status: stored,
          },
        });
        return stored;
      },

      hydrateFromServer: async () => {
        const { me } = get();
        if (!me) return;
        const { fetchMyProfile } = await backendApi();
        const profile = await fetchMyProfile();
        if (!profile) return;
        const next: User = {
          ...me,
          displayName: profile.displayName,
          userId: profile.userId,
          avatarSeed: profile.avatarSeed,
          status: profile.status,
        };
        writeProfileForPhone(me.phone, next);
        set({ me: next });
      },

      signOut: () => {
        const { refreshToken } = get();
        // Fire-and-forget revoke — we don't block sign-out on this.
        if (refreshToken) {
          fetch(`${authApiBase()}/logout`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ refreshToken }),
          }).catch(() => {
            /* offline — token expires in 30 days anyway */
          });
        }
        // Tear down push subscription before the token is cleared, so
        // the unsubscribe HTTP call still authenticates. Best-effort
        // — if it fails the server's 410-cleanup catches it eventually.
        void unsubscribeFromPush();
        set({
          phase: "idle",
          pendingPhone: null,
          me: null,
          accessToken: null,
          refreshToken: null,
          accessExpiresAt: 0,
        });
      },
    }),
    {
      // v3 because the persisted shape now includes auth tokens.
      // Existing v2 sessions stay signed in (their ``me`` survives the
      // migration) but their access token is missing — the
      // backend-api refresh path issues a 401 → re-signin flow.
      name: "chitchat.auth.v3",
      partialize: (s) => ({
        phase: s.phase,
        pendingPhone: s.pendingPhone,
        me: s.me,
        accessToken: s.accessToken,
        refreshToken: s.refreshToken,
        accessExpiresAt: s.accessExpiresAt,
      }),
    },
  ),
);

/* ──────────────────────────────────────────────────────────────────────
 *  Per-phone profile cache (so re-login skips the profile-setup screen).
 *
 *  Keyed by phone, NOT by userId — phone is the auth handle, userId is
 *  the search handle. If a user changes their userId later (not currently
 *  exposed but easy to add), the per-phone profile reflects the new
 *  one without invalidating the cache.
 * ────────────────────────────────────────────────────────────────── */

const PROFILES_KEY = "chitchat.profiles.v2";

function readAllProfiles(): Record<string, User> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(PROFILES_KEY);
    return raw ? (JSON.parse(raw) as Record<string, User>) : {};
  } catch {
    return {};
  }
}

function readProfileForPhone(phone: string): User | null {
  return readAllProfiles()[phone] ?? null;
}

function writeProfileForPhone(phone: string, user: User): void {
  if (typeof window === "undefined") return;
  const all = readAllProfiles();
  all[phone] = user;
  try {
    window.localStorage.setItem(PROFILES_KEY, JSON.stringify(all));
  } catch {
    // Quota or disabled — silently drop.
  }
}
