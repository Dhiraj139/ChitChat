/**
 * Web Push subscription helpers — Phase 5.
 *
 * Registers ``/sw.js``, subscribes the browser to push with the server's
 * VAPID public key, then POSTs the resulting subscription to
 * ``/api/push/subscribe`` so the server can fan messages out when the
 * recipient has no live WebSocket connection.
 *
 * Called by the settings sheet after the user grants notification
 * permission and on sign-out to clean up.
 */

import { useAuth } from "../hooks/useAuth.js";

const PARTY_HOST =
  (import.meta.env.VITE_PARTY_HOST as string | undefined) ?? "127.0.0.1:1999";

function apiBase(): string {
  const scheme =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "https"
      : "http";
  return `${scheme}://${PARTY_HOST}/parties/main/main/api`;
}

/** Check whether the browser supports the push primitives we need.
 *  Safari ≤ 15, Firefox in private mode, and most in-app webviews
 *  return false here — callers should treat push as opt-in *and*
 *  best-effort. */
export function pushSupported(): boolean {
  if (typeof window === "undefined") return false;
  if (!("serviceWorker" in navigator)) return false;
  if (!("PushManager" in window)) return false;
  if (!("Notification" in window)) return false;
  return true;
}

/** Convert a base64url public key into the Uint8Array form
 *  ``PushManager.subscribe`` expects for ``applicationServerKey``.
 *  Builds the view over an explicit ``ArrayBuffer`` (not the default
 *  ``ArrayBufferLike``) so it satisfies ``BufferSource`` under TS 5.7+
 *  strict typing. */
function base64UrlToUint8(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const out = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;

/** Idempotent SW registration. Returns ``null`` if the browser doesn't
 *  support it OR the registration failed (production caller treats null
 *  as "push disabled"). */
async function ensureRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null;
  if (registrationPromise) return registrationPromise;
  registrationPromise = navigator.serviceWorker
    .register("/sw.js")
    .catch(() => null);
  return registrationPromise;
}

/** Pull the VAPID public key from the server. Cached for the page
 *  lifetime — the key rarely rotates and a stale value just means the
 *  next subscribe attempt fails noisily. */
let publicKeyPromise: Promise<string | null> | null = null;
async function fetchPublicKey(): Promise<string | null> {
  if (publicKeyPromise) return publicKeyPromise;
  publicKeyPromise = (async () => {
    try {
      const res = await fetch(`${apiBase()}/push/public-key`);
      if (!res.ok) return null;
      const body = (await res.json()) as { publicKey?: unknown };
      return typeof body.publicKey === "string" ? body.publicKey : null;
    } catch {
      return null;
    }
  })();
  return publicKeyPromise;
}

/** Subscribe the current browser to push for the signed-in user.
 *
 *  Returns ``true`` if the subscription is live + registered with the
 *  server. Returns ``false`` on any failure — caller should not retry
 *  in a tight loop; the user can re-click the settings toggle. */
export async function subscribeForPush(): Promise<boolean> {
  if (!pushSupported()) return false;
  if (Notification.permission !== "granted") return false;

  const reg = await ensureRegistration();
  if (!reg) return false;

  const publicKey = await fetchPublicKey();
  if (!publicKey) return false;

  let sub: PushSubscription;
  try {
    const existing = await reg.pushManager.getSubscription();
    sub =
      existing ??
      (await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: base64UrlToUint8(publicKey),
      }));
  } catch {
    return false;
  }

  const payload = subscriptionToWire(sub);
  if (!payload) return false;

  // POST with one transparent refresh-and-retry on 401, mirroring the
  // ``tryAuthedJson`` pattern in ``backend-api.ts``. This matters when
  // the access token has expired between sign-in and the user
  // toggling notifications on.
  const url = `${apiBase()}/push/subscribe`;
  const body = JSON.stringify(payload);
  const state = useAuth.getState();
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: jsonAuthHeaders(state.accessToken),
      body,
    });
  } catch {
    return false;
  }
  if (res.status === 401) {
    const fresh = await state.refreshAccessToken();
    if (!fresh) return false;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: jsonAuthHeaders(fresh),
        body,
      });
    } catch {
      return false;
    }
  }
  return res.ok;
}

function jsonAuthHeaders(token: string | null): HeadersInit {
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** Cancel the browser subscription + tell the server to drop the row.
 *  Best-effort: a network failure here is acceptable because the
 *  server's 410 cleanup will eventually catch dead subscriptions. */
export async function unsubscribeFromPush(): Promise<void> {
  if (!pushSupported()) return;
  const reg = await ensureRegistration();
  if (!reg) return;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  const endpoint = sub.endpoint;
  try {
    await sub.unsubscribe();
  } catch {
    // ignore — we still try to tell the server.
  }
  try {
    const token = useAuth.getState().accessToken;
    await fetch(`${apiBase()}/push/unsubscribe`, {
      method: "POST",
      headers: jsonAuthHeaders(token),
      body: JSON.stringify({ endpoint }),
    });
  } catch {
    // ignore
  }
}

/** Convert a ``PushSubscription`` into the wire shape the server
 *  expects. Returns ``null`` if any required field is missing — should
 *  be impossible in a browser that actually supports push, but the
 *  spec leaves it as ``ArrayBuffer | null`` so we guard. */
function subscriptionToWire(sub: PushSubscription): {
  endpoint: string;
  keys: { p256dh: string; auth: string };
} | null {
  const p256dhRaw = sub.getKey("p256dh");
  const authRaw = sub.getKey("auth");
  if (!p256dhRaw || !authRaw) return null;
  return {
    endpoint: sub.endpoint,
    keys: {
      p256dh: bufferToBase64Url(p256dhRaw),
      auth: bufferToBase64Url(authRaw),
    },
  };
}

function bufferToBase64Url(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
