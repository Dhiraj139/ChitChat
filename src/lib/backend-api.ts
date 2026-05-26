/**
 * Thin HTTP client for the ChitChat backend (PartyKit Worker).
 *
 * URLs are shaped: ``<PARTY_HOST>/parties/main/main/api/<route>``.
 *
 * AUTH (Phase 3): attach the access JWT in ``Authorization: Bearer …``
 * on every request. On 401, transparently exchange the refresh token
 * for a new access token and retry once. If the refresh fails, the
 * caller gets an empty response (we don't force-redirect from here;
 * the auth store flips ``phase`` to ``"idle"`` and the App re-renders
 * the sign-in screen on the next paint).
 */

import { useAuth } from "../hooks/useAuth.js";
import type { Message, Phone } from "../types.js";

const PARTY_HOST =
  (import.meta.env.VITE_PARTY_HOST as string | undefined) ?? "127.0.0.1:1999";

function apiBase(): string {
  const scheme =
    typeof window !== "undefined" && window.location.protocol === "https:" ? "https" : "http";
  return `${scheme}://${PARTY_HOST}/parties/main/main/api`;
}

/** GET wrapper with auto-refresh on 401. Returns the parsed body on
 *  success, ``null`` on any error so callers can soft-fail. */
async function authedGet<T>(path: string): Promise<T | null> {
  try {
    const r = await tryAuthedFetch(path);
    if (!r || !r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

async function tryAuthedFetch(path: string): Promise<Response | null> {
  const state = useAuth.getState();
  const token = state.accessToken;
  const url = `${apiBase()}${path}`;
  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
  let r = await fetch(url, { headers });
  if (r.status !== 401) return r;
  // Try one refresh + retry.
  const fresh = await state.refreshAccessToken();
  if (!fresh) return r;
  r = await fetch(url, { headers: { Authorization: `Bearer ${fresh}` } });
  return r;
}

/** Auth-aware JSON-body POST / DELETE. Same refresh-retry on 401 as
 *  ``tryAuthedFetch`` — duplicated body assembly so the request body
 *  is re-used after a fresh token. Returns the Response (caller
 *  decides what to do) or ``null`` on network failure. */
async function tryAuthedJson(
  path: string,
  method: "POST" | "DELETE",
  body?: unknown,
): Promise<Response | null> {
  const state = useAuth.getState();
  const token = state.accessToken;
  const url = `${apiBase()}${path}`;
  const init: RequestInit = {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  let r: Response;
  try {
    r = await fetch(url, init);
  } catch {
    return null;
  }
  if (r.status !== 401) return r;
  const fresh = await state.refreshAccessToken();
  if (!fresh) return r;
  try {
    r = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${fresh}`,
      },
    });
  } catch {
    return null;
  }
  return r;
}

interface RecentMessagesResponse {
  messages: Message[];
}

export async function fetchRecentMessages(
  _phone: Phone,
  limit = 500,
): Promise<Message[]> {
  // The phone is no longer sent as a query param — the server derives
  // it from the JWT. We keep the parameter in the signature for
  // backward source-compat with the Phase 2 call sites; the value is
  // ignored.
  const body = await authedGet<RecentMessagesResponse>(`/messages/recent?limit=${limit}`);
  return body?.messages ?? [];
}

export async function fetchMessagesBetween(
  _phone: Phone,
  peer: Phone,
  before?: number,
  limit = 50,
): Promise<Message[]> {
  const params = new URLSearchParams({ peer, limit: String(limit) });
  if (before !== undefined) params.set("before", String(before));
  const body = await authedGet<RecentMessagesResponse>(
    `/messages/between?${params.toString()}`,
  );
  return body?.messages ?? [];
}

/* ────────────────────────────────────────────────────────────────────
 * Phase 6 — sessions, blocks, status, profile-me
 * ────────────────────────────────────────────────────────────────── */

export interface ActiveSession {
  refreshHash: string;
  deviceLabel: string | null;
  createdAt: number;
  lastUsedAt: number | null;
  expiresAt: number;
}

export async function fetchActiveSessions(): Promise<ActiveSession[]> {
  const body = await authedGet<{ sessions: ActiveSession[] }>("/sessions");
  return body?.sessions ?? [];
}

export async function revokeActiveSession(refreshHash: string): Promise<boolean> {
  const r = await tryAuthedJson("/sessions/revoke", "POST", { refreshHash });
  return !!r?.ok;
}

export interface BlockedRow {
  blocked: Phone;
  createdAt: number;
}

export async function fetchBlockedList(): Promise<BlockedRow[]> {
  const body = await authedGet<{ blocks: BlockedRow[] }>("/blocks");
  return body?.blocks ?? [];
}

export async function blockPhone(phone: Phone): Promise<boolean> {
  const r = await tryAuthedJson("/blocks", "POST", { phone });
  return !!r?.ok;
}

export async function unblockPhone(phone: Phone): Promise<boolean> {
  const r = await tryAuthedJson(`/blocks/${encodeURIComponent(phone)}`, "DELETE");
  return !!r?.ok;
}

/** Update the signed-in user's status. Returns the clamped value the
 *  server stored, or ``null`` on failure. */
export async function updateMyStatus(status: string): Promise<string | null> {
  const r = await tryAuthedJson("/profile/status", "POST", { status });
  if (!r?.ok) return null;
  try {
    const body = (await r.json()) as { ok: boolean; status: string | null };
    return body.ok ? body.status : null;
  } catch {
    return null;
  }
}

interface ProfileMeResponse {
  profile: {
    phone: Phone;
    userId: string;
    displayName: string;
    avatarSeed: string;
    status: string | null;
    statusUpdatedAt: number | null;
  } | null;
}

/** Fetch the caller's own profile (used to hydrate status after a
 *  clean install where localStorage doesn't have it yet). */
export async function fetchMyProfile(): Promise<ProfileMeResponse["profile"]> {
  const body = await authedGet<ProfileMeResponse>("/profile/me");
  return body?.profile ?? null;
}
