/**
 * Realtime bus — pub/sub for ``RealtimeEvent`` envelopes + RPC helpers
 * for the user registry.
 *
 * Two transports running side-by-side:
 *
 *  1. BroadcastChannel — cross-tab inside the same browser. Free,
 *     instantaneous, no network. Carries ``message`` / ``typing`` /
 *     ``reaction`` envelopes (not the registry RPCs).
 *
 *  2. PartyKit WebSocket — cross-browser, cross-device. Carries every
 *     envelope kind. Connects to ``main`` with the user's phone as
 *     the identity query param. On connect we additionally send a
 *     ``register`` envelope so the server's user registry stays fresh.
 *
 * The server-side dedupe key is the message ``id`` — ``useChats`` short-
 * circuits if a duplicate envelope arrives via the other transport.
 */

import { nanoid } from "nanoid";
import { PartySocket } from "partysocket";
import type { Phone, RealtimeEvent, SenderProfile, User, UserId } from "../types.js";

const CHANNEL_NAME = "chitchat-v1";
const PARTY_ROOM = "main";
/** How long to wait for ``searchResult`` before giving up. */
const SEARCH_TIMEOUT_MS = 3500;

type Listener = (event: RealtimeEvent) => void;

/* ────────────────────────────────────────────────────────────────────── */

let channel: BroadcastChannel | null = null;
let socket: PartySocket | null = null;
let activeMe: User | null = null;
const listeners = new Set<Listener>();
/** Pending search round-trips keyed by requestId. */
const pendingSearches = new Map<
  string,
  {
    resolve: (user: SenderProfile | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

const PARTY_HOST =
  (import.meta.env.VITE_PARTY_HOST as string | undefined) ?? "127.0.0.1:1999";

/* ────────────────────────────────────────────────────────────────────── */

function ensureChannel(): BroadcastChannel | null {
  if (typeof window === "undefined") return null;
  if (typeof BroadcastChannel === "undefined") return null;
  if (channel) return channel;
  channel = new BroadcastChannel(CHANNEL_NAME);
  channel.addEventListener("message", (e) => {
    const event = e.data as RealtimeEvent | undefined;
    if (!event || typeof event !== "object" || !("kind" in event)) return;
    fanOutToListeners(event);
  });
  return channel;
}

function ensureSocket(me: User): PartySocket {
  if (socket) return socket;
  // PartySocket's ``query`` is re-read on every (re)connect, so making
  // it a function lets us refresh the token without rebuilding the
  // socket. The server prefers ``token`` (validates JWT signature);
  // falls back to ``phone`` for clients that signed in pre-Phase-3.
  socket = new PartySocket({
    host: PARTY_HOST,
    room: PARTY_ROOM,
    query: () => {
      const q: Record<string, string> = { phone: me.phone };
      if (typeof window !== "undefined") {
        try {
          const raw = window.localStorage.getItem("chitchat.auth.v3");
          if (raw) {
            const parsed = JSON.parse(raw) as { state?: { accessToken?: string } };
            const token = parsed.state?.accessToken;
            if (typeof token === "string" && token.length > 0) {
              q.token = token;
            }
          }
        } catch {
          // ignore — phone-only fallback is fine
        }
      }
      return q;
    },
  });

  socket.addEventListener("open", () => {
    // Re-send register on every (re)connect so the server's registry
    // stays fresh across DO restarts. ``partysocket`` retries with
    // backoff, so this fires after any flap.
    if (activeMe) {
      sendOverSocket({
        kind: "register",
        profile: profileFromUser(activeMe),
      });
    }
  });

  socket.addEventListener("message", (e) => {
    let event: RealtimeEvent;
    try {
      event = JSON.parse(e.data as string) as RealtimeEvent;
    } catch {
      return;
    }
    if (!event || typeof event !== "object" || !("kind" in event)) return;

    // Route searchResult → pending promise; do NOT fan out to listeners.
    if (event.kind === "searchResult") {
      const pending = pendingSearches.get(event.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingSearches.delete(event.requestId);
        pending.resolve(event.user);
      }
      return;
    }

    fanOutToListeners(event);
  });

  socket.addEventListener("error", (e) => {
    console.warn("[realtime] PartyKit socket error", e);
  });
  return socket;
}

function sendOverSocket(event: RealtimeEvent): void {
  if (!socket) return;
  try {
    socket.send(JSON.stringify(event));
  } catch (err) {
    console.warn("[realtime] socket send failed", err);
  }
}

function profileFromUser(u: User): SenderProfile {
  return {
    phone: u.phone,
    userId: u.userId,
    displayName: u.displayName,
    avatarSeed: u.avatarSeed,
  };
}

/* ────────────────────────────────────────────────────────────────────── */

/** Open both transports for the signed-in user. Idempotent. */
export function connect(me: User): void {
  activeMe = me;
  ensureChannel();
  ensureSocket(me);
}

/** Close both transports. */
export function disconnect(): void {
  // Cancel any in-flight searches.
  for (const p of pendingSearches.values()) {
    clearTimeout(p.timer);
    p.resolve(null);
  }
  pendingSearches.clear();

  if (socket) {
    try {
      socket.close();
    } catch {
      // already closed
    }
    socket = null;
  }
  activeMe = null;
}

/** Broadcast a chat envelope on both transports. Used for ``message``,
 *  ``typing``, and ``reaction`` envelopes — not registry RPCs. */
export function publish(event: RealtimeEvent): void {
  if (event.kind === "register" || event.kind === "search" || event.kind === "searchResult") {
    // Registry envelopes are PartyKit-only — BroadcastChannel doesn't
    // know about cross-browser peers.
    sendOverSocket(event);
    return;
  }

  if (channel) {
    try {
      channel.postMessage(event);
    } catch (err) {
      console.warn("[realtime] BroadcastChannel.postMessage threw", err);
    }
  }
  sendOverSocket(event);
}

/** Subscribe to every chat envelope from either transport. ``register`` /
 *  ``search`` / ``searchResult`` are handled internally and never fan
 *  out to listeners. */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Subscribe to presence updates for a set of peer phones. The server
 *  responds with one ``presence`` envelope per phone (current state) and
 *  then pushes additional ``presence`` envelopes whenever any of them
 *  flip online/offline. Idempotent — replaces the previous subscription
 *  set entirely. */
export function subscribePresence(phones: Phone[]): void {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    // Will fire on the next ``open`` event via the chats store's
    // re-subscribe-on-reconnect path; not our concern here.
    return;
  }
  sendOverSocket({ kind: "presenceSubscribe", phones });
}

/** Look up another user by their searchable ``userId``. Resolves to the
 *  matching ``SenderProfile`` or ``null`` if no match (or the server
 *  times out, or we're offline). */
export function searchByUserId(userId: UserId): Promise<SenderProfile | null> {
  return new Promise<SenderProfile | null>((resolve) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      // Not connected — we can't search the directory. Resolve null so
      // the UI shows "no user found" rather than spinning forever.
      resolve(null);
      return;
    }
    const requestId = nanoid(10);
    const timer = setTimeout(() => {
      pendingSearches.delete(requestId);
      resolve(null);
    }, SEARCH_TIMEOUT_MS);
    pendingSearches.set(requestId, { resolve, timer });
    sendOverSocket({ kind: "search", requestId, userId });
  });
}

function fanOutToListeners(event: RealtimeEvent): void {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (err) {
      console.error("[realtime] listener threw", err);
    }
  }
}
