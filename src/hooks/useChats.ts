/**
 * Chats store — messages + thread list + realtime delivery + reactions +
 * edit/delete + read receipts + presence + mute.
 *
 * Per-user storage. Each signed-in user (keyed by phone) has their own
 * persisted blob: ``chitchat.chats.<phone>.v2``.
 */

import { nanoid } from "nanoid";
import { create } from "zustand";
import { fetchRecentMessages } from "../lib/backend-api.js";
import { chime, fireDesktopNotification } from "../lib/notify.js";
import {
  connect,
  disconnect,
  publish,
  subscribe,
  subscribePresence,
} from "../lib/realtime.js";
import type {
  Attachment,
  ChatThread,
  Message,
  Phone,
  Presence,
  Reactions,
  RealtimeEvent,
  ReplySnapshot,
  SenderProfile,
  User,
} from "../types.js";

interface ChatsState {
  messagesByPeer: Record<Phone, Message[]>;
  threads: Record<Phone, ChatThread>;
  typingPeers: Set<Phone>;
  presenceByPhone: Record<Phone, Presence>;
  /** Phone of the peer whose thread is currently open and visible.
   *  Notifications are suppressed for inbound messages on this peer
   *  when the document is focused, since the user is actively looking. */
  activePeer: Phone | null;

  init: (me: User) => void;
  destroy: () => void;

  openThread: (peer: Phone, profile?: Partial<SenderProfile>) => void;
  /** Sets ``activePeer`` for the notification suppression heuristic.
   *  Called by ChatView on mount + when the route changes. */
  setActivePeer: (peer: Phone | null) => void;
  toggleMute: (peer: Phone) => void;

  send: (
    peer: Phone,
    text: string,
    me: User,
    opts?: {
      replyTo?: ReplySnapshot;
      attachments?: Attachment[];
      forwardedFrom?: { fromUserId: string; fromDisplayName?: string };
    },
  ) => void;
  toggleReaction: (peer: Phone, messageId: string, emoji: string, me: User) => void;
  editMessage: (peer: Phone, messageId: string, newText: string, me: User) => void;
  deleteMessage: (peer: Phone, messageId: string, me: User) => void;
  /** Pin (or unpin) a message at the top of the thread. Passing the
   *  same id that's already pinned unpins it (toggle semantics).
   *  Local-only state for now — peers don't see your pin. */
  togglePin: (peer: Phone, messageId: string) => void;
  /** Forward a message to another (or same) peer. Sends a new envelope
   *  with ``forwardedFrom`` set so the destination renders a "Forwarded"
   *  label. */
  forwardMessage: (
    sourcePeer: Phone,
    messageId: string,
    destPeer: Phone,
    me: User,
  ) => void;
  /** Fire read receipts for every message in the thread up to now.
   *  Called by ChatView on open and on inbound message arrival while
   *  the thread is open. */
  markThreadRead: (peer: Phone, me: User) => void;

  emitTyping: (peer: Phone, isTyping: boolean, me: User) => void;
}

let unsubFn: (() => void) | null = null;
let initialized = false;
let storageKey: string | null = null;
let activeMe: User | null = null;
const typingTimers = new Map<Phone, ReturnType<typeof setTimeout>>();
const TYPING_CLEAR_MS = 2500;

function storageKeyFor(phone: Phone): string {
  // v2 because the Message shape gained editedAt / deletedAt / delivered
  // /readAt + ChatThread gained muted. Old persisted blobs are still
  // readable (the new fields are optional), but bumping is cheap insurance.
  return `chitchat.chats.${phone}.v2`;
}

interface PersistedShape {
  messagesByPeer: Record<Phone, Message[]>;
  threads: Record<Phone, ChatThread>;
}

function readPersisted(key: string): PersistedShape {
  if (typeof window === "undefined") return { messagesByPeer: {}, threads: {} };
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { messagesByPeer: {}, threads: {} };
    const parsed = JSON.parse(raw) as PersistedShape;
    return {
      messagesByPeer: parsed.messagesByPeer ?? {},
      threads: parsed.threads ?? {},
    };
  } catch {
    return { messagesByPeer: {}, threads: {} };
  }
}

function writePersisted(key: string, value: PersistedShape): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* quota / disabled — drop */
  }
}

export const useChats = create<ChatsState>((set, get) => ({
  messagesByPeer: {},
  threads: {},
  typingPeers: new Set(),
  presenceByPhone: {},
  activePeer: null,

  setActivePeer: (peer) => set({ activePeer: peer }),

  init: (me) => {
    if (initialized) return;
    initialized = true;
    activeMe = me;
    storageKey = storageKeyFor(me.phone);
    const loaded = readPersisted(storageKey);
    set({
      messagesByPeer: loaded.messagesByPeer,
      threads: loaded.threads,
      typingPeers: new Set(),
      presenceByPhone: {},
    });
    unsubFn = subscribe((event) => handleIncoming(event, set, get));
    connect(me);
    // Ask the server for presence on every existing peer. The realtime
    // layer queues this until the socket is OPEN, but is safe to call
    // immediately because the socket is created synchronously above.
    const peers = Object.keys(loaded.threads);
    if (peers.length > 0) {
      setTimeout(() => subscribePresence(peers), 100);
    }

    // ── Backfill from server (Phase 2) ─────────────────────────────
    // Pull the user's recent message history from D1 via HTTP. This
    // is what makes "sign in from a fresh device → see chat history"
    // work — without it, the chat list is empty until the first new
    // message arrives. Returns immediately if the backend isn't
    // reachable (no D1 bound, dev without partykit, etc.); the
    // localStorage cache then carries the UX alone.
    //
    // Each backfilled message goes through ``appendMessageState``,
    // which dedupes by ``id`` against what we already loaded from
    // localStorage. Duplicates are no-ops.
    void backfillFromServer(me, set);
  },

  destroy: () => {
    if (unsubFn) {
      unsubFn();
      unsubFn = null;
    }
    disconnect();
    for (const t of typingTimers.values()) clearTimeout(t);
    typingTimers.clear();
    initialized = false;
    activeMe = null;
    storageKey = null;
    set({
      messagesByPeer: {},
      threads: {},
      typingPeers: new Set(),
      presenceByPhone: {},
      activePeer: null,
    });
  },

  openThread: (peer, profile) => {
    set((s) => {
      const existing = s.threads[peer];
      const nextThread: ChatThread = existing
        ? {
            ...existing,
            peerName: profile?.displayName ?? existing.peerName,
            peerUserId: profile?.userId ?? existing.peerUserId,
            peerAvatarSeed: profile?.avatarSeed ?? existing.peerAvatarSeed,
            unreadCount: 0,
          }
        : {
            peer,
            peerName: profile?.displayName,
            peerUserId: profile?.userId,
            peerAvatarSeed: profile?.avatarSeed,
            unreadCount: 0,
          };
      const nextThreads = { ...s.threads, [peer]: nextThread };
      persistFromState({ messagesByPeer: s.messagesByPeer, threads: nextThreads });
      // Subscribe to this peer's presence (re-subscribe sends the full
      // set — harmless to include peers we already track).
      subscribePresence(Object.keys(nextThreads));
      return { threads: nextThreads };
    });
  },

  toggleMute: (peer) => {
    set((s) => {
      const t = s.threads[peer];
      if (!t) return {};
      const nextThreads = { ...s.threads, [peer]: { ...t, muted: !t.muted } };
      persistFromState({ messagesByPeer: s.messagesByPeer, threads: nextThreads });
      return { threads: nextThreads };
    });
  },

  send: (peer, text, me, opts) => {
    const trimmed = text.trim();
    // Strip transient ``dataUrl`` from attachments before persisting or
    // broadcasting. Phase 4 composer chips carry a local blob: URL on
    // ``dataUrl`` for an instant preview — but those URLs are only
    // valid in the sender's tab and would bloat the WebSocket envelope
    // (a 2 MB image becomes ~2.7 MB base64). The R2-backed ``url``
    // field is the canonical source of truth across devices and
    // reloads. Single funnel, never bypassed by future call sites.
    const attachments = stripLocalPreviewUrls(opts?.attachments ?? []);
    // Empty payload (no text + no attachments) is a no-op so the user
    // can't accidentally fire a blank bubble.
    if (!trimmed && attachments.length === 0) return;
    const msg: Message = {
      id: nanoid(10),
      from: me.phone,
      to: peer,
      text: trimmed,
      createdAt: Date.now(),
      status: "delivered",
      ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(opts?.forwardedFrom ? { forwardedFrom: opts.forwardedFrom } : {}),
    };
    set((s) => appendMessageState(s, msg, peer));
    publish({
      kind: "message",
      message: msg,
      senderProfile: {
        phone: me.phone,
        userId: me.userId,
        displayName: me.displayName,
        avatarSeed: me.avatarSeed,
        // Phase 6: piggyback the current status so peers' threads pick
        // up the new value without a separate fan-out envelope.
        status: me.status ?? null,
      },
    });
  },

  toggleReaction: (peer, messageId, emoji, me) => {
    const list = get().messagesByPeer[peer];
    const msg = list?.find((m) => m.id === messageId);
    if (!msg) return;
    const currentForEmoji = msg.reactions?.[emoji] ?? [];
    const op: "add" | "remove" = currentForEmoji.includes(me.phone) ? "remove" : "add";
    set((s) => applyReactionState(s, peer, messageId, emoji, me.phone, op));
    publish({
      kind: "reaction",
      messageId,
      from: me.phone,
      to: peer,
      reactor: me.phone,
      emoji,
      op,
    });
  },

  editMessage: (peer, messageId, newText, me) => {
    const trimmed = newText.trim();
    if (!trimmed) return;
    const list = get().messagesByPeer[peer];
    const msg = list?.find((m) => m.id === messageId);
    if (!msg || msg.from !== me.phone) return; // only edit your own
    const editedAt = Date.now();
    set((s) => applyEditState(s, peer, messageId, trimmed, editedAt));
    publish({
      kind: "edit",
      messageId,
      from: me.phone,
      to: peer,
      text: trimmed,
      editedAt,
    });
  },

  deleteMessage: (peer, messageId, me) => {
    const list = get().messagesByPeer[peer];
    const msg = list?.find((m) => m.id === messageId);
    if (!msg || msg.from !== me.phone) return; // only delete your own
    const deletedAt = Date.now();
    set((s) => applyDeleteState(s, peer, messageId, deletedAt));
    publish({
      kind: "delete",
      messageId,
      from: me.phone,
      to: peer,
      deletedAt,
    });
  },

  markThreadRead: (peer, me) => {
    const list = get().messagesByPeer[peer];
    if (!list || list.length === 0) return;
    // Find the latest INBOUND message createdAt — that's our read mark.
    let latestInbound = 0;
    for (const m of list) {
      if (m.from === peer && m.createdAt > latestInbound) latestInbound = m.createdAt;
    }
    if (latestInbound === 0) return;
    publish({
      kind: "receipt",
      from: me.phone,
      to: peer,
      op: "read",
      upToCreatedAt: latestInbound,
      ackAt: Date.now(),
    });
  },

  emitTyping: (peer, isTyping, me) => {
    publish({ kind: "typing", from: me.phone, to: peer, isTyping });
  },

  togglePin: (peer, messageId) => {
    set((s) => {
      const t = s.threads[peer];
      if (!t) return {};
      const nextPin = t.pinnedMessageId === messageId ? undefined : messageId;
      const nextThread: ChatThread = { ...t, pinnedMessageId: nextPin };
      const nextThreads = { ...s.threads, [peer]: nextThread };
      persistFromState({ messagesByPeer: s.messagesByPeer, threads: nextThreads });
      return { threads: nextThreads };
    });
  },

  forwardMessage: (sourcePeer, messageId, destPeer, me) => {
    const list = get().messagesByPeer[sourcePeer];
    const src = list?.find((m) => m.id === messageId);
    if (!src) return;
    if (src.deletedAt) return; // can't forward a tombstone
    // Resolve the original sender's display info for the "Forwarded
    // from" label. If it was OUR message, attribute to us; otherwise
    // use the peer's cached profile (best we have without a roster).
    const sourceThread = get().threads[sourcePeer];
    const forwardedFrom =
      src.from === me.phone
        ? { fromUserId: me.userId, fromDisplayName: me.displayName }
        : {
            fromUserId: sourceThread?.peerUserId ?? src.from,
            fromDisplayName: sourceThread?.peerName,
          };
    // Re-use ``send`` so the optimistic echo + realtime broadcast path
    // is identical. Forwarded messages carry the attachments by value
    // (the receiver doesn't need to fetch from the original sender).
    get().send(destPeer, src.text, me, {
      attachments: src.attachments,
      forwardedFrom,
    });
  },
}));

/* ────────────────────────────────────────────────────────────────────── */

/** Drop transient blob: ``dataUrl`` fields from attachments before they
 *  hit state / persistence / the wire. See ``send`` for the rationale.
 *  Exported so tests can verify the strip behaviour without spinning up
 *  the whole store. */
export function stripLocalPreviewUrls(atts: Attachment[]): Attachment[] {
  if (atts.length === 0) return atts;
  let mutated = false;
  const out: Attachment[] = [];
  for (const a of atts) {
    if (a.dataUrl && a.dataUrl.startsWith("blob:")) {
      const { dataUrl: _drop, ...rest } = a;
      out.push(rest);
      mutated = true;
    } else {
      out.push(a);
    }
  }
  return mutated ? out : atts;
}

function appendMessageState(
  state: ChatsState,
  msg: Message,
  peer: Phone,
  incomingProfile?: SenderProfile,
  /** Explicit "this is an inbound peer message" flag — set true by
   *  ``handleIncoming``, false by ``send`` (echo) and
   *  ``backfillFromServer`` (history). Without the flag we'd
   *  previously fall back to ``incomingProfile !== undefined`` as a
   *  proxy, which silently broke unread counts for messages flushed
   *  from the offline inbox (those arrive without a senderProfile). */
  isInbound = false,
): Partial<ChatsState> {
  const existingList = state.messagesByPeer[peer] ?? [];
  if (existingList.some((m) => m.id === msg.id)) return {};
  const nextMessages = [...existingList, msg];
  const nextByPeer = { ...state.messagesByPeer, [peer]: nextMessages };
  const existingThread: ChatThread =
    state.threads[peer] ?? { peer, unreadCount: 0 };
  const nextThread: ChatThread = {
    ...existingThread,
    peerName: incomingProfile?.displayName ?? existingThread.peerName,
    peerUserId: incomingProfile?.userId ?? existingThread.peerUserId,
    peerAvatarSeed: incomingProfile?.avatarSeed ?? existingThread.peerAvatarSeed,
    // Phase 6 — snapshot peer status. ``null`` from the wire means the
    // peer explicitly cleared their status; ``undefined`` means no
    // update in this envelope, so we keep what we had.
    peerStatus:
      incomingProfile?.status !== undefined
        ? incomingProfile.status
        : existingThread.peerStatus,
    lastMessage: msg,
    unreadCount: isInbound
      ? existingThread.unreadCount + 1
      : existingThread.unreadCount,
  };
  const nextThreads = { ...state.threads, [peer]: nextThread };
  persistFromState({ messagesByPeer: nextByPeer, threads: nextThreads });
  return { messagesByPeer: nextByPeer, threads: nextThreads };
}

function applyReactionState(
  state: ChatsState,
  peer: Phone,
  messageId: string,
  emoji: string,
  reactor: Phone,
  op: "add" | "remove",
): Partial<ChatsState> {
  const list = state.messagesByPeer[peer];
  if (!list) return {};
  const idx = list.findIndex((m) => m.id === messageId);
  if (idx < 0) return {};
  const msg = list[idx];
  if (!msg) return {};
  const prev: Reactions = msg.reactions ?? {};
  const prevList = prev[emoji] ?? [];
  let nextList: Phone[];
  if (op === "add") {
    if (prevList.includes(reactor)) return {};
    nextList = [...prevList, reactor];
  } else {
    if (!prevList.includes(reactor)) return {};
    nextList = prevList.filter((p) => p !== reactor);
  }
  const nextReactions: Reactions = { ...prev };
  if (nextList.length === 0) delete nextReactions[emoji];
  else nextReactions[emoji] = nextList;
  const nextMsg: Message = { ...msg, reactions: nextReactions };
  const nextList2 = [...list];
  nextList2[idx] = nextMsg;
  const nextByPeer = { ...state.messagesByPeer, [peer]: nextList2 };
  persistFromState({ messagesByPeer: nextByPeer, threads: state.threads });
  return { messagesByPeer: nextByPeer };
}

function applyEditState(
  state: ChatsState,
  peer: Phone,
  messageId: string,
  text: string,
  editedAt: number,
): Partial<ChatsState> {
  const list = state.messagesByPeer[peer];
  if (!list) return {};
  const idx = list.findIndex((m) => m.id === messageId);
  if (idx < 0) return {};
  const msg = list[idx];
  if (!msg) return {};
  // Refuse to edit a deleted message.
  if (msg.deletedAt) return {};
  const nextMsg: Message = { ...msg, text, editedAt };
  const nextList = [...list];
  nextList[idx] = nextMsg;
  const nextByPeer = { ...state.messagesByPeer, [peer]: nextList };
  // If this was the thread's last message, refresh the preview.
  const thread = state.threads[peer];
  const nextThread: ChatThread | undefined =
    thread && thread.lastMessage?.id === messageId
      ? { ...thread, lastMessage: nextMsg }
      : thread;
  const nextThreads = nextThread ? { ...state.threads, [peer]: nextThread } : state.threads;
  persistFromState({ messagesByPeer: nextByPeer, threads: nextThreads });
  return { messagesByPeer: nextByPeer, threads: nextThreads };
}

function applyDeleteState(
  state: ChatsState,
  peer: Phone,
  messageId: string,
  deletedAt: number,
): Partial<ChatsState> {
  const list = state.messagesByPeer[peer];
  if (!list) return {};
  const idx = list.findIndex((m) => m.id === messageId);
  if (idx < 0) return {};
  const msg = list[idx];
  if (!msg) return {};
  // Tombstone: keep the message in place so reply-quotes don't break, but
  // blank out the text + drop reactions + attachments (none of which are
  // meaningful on a deleted message).
  const nextMsg: Message = {
    ...msg,
    text: "",
    deletedAt,
    reactions: undefined,
    attachments: undefined,
  };
  const nextList = [...list];
  nextList[idx] = nextMsg;
  const nextByPeer = { ...state.messagesByPeer, [peer]: nextList };
  const thread = state.threads[peer];
  let nextThread: ChatThread | undefined = thread;
  if (thread) {
    if (thread.lastMessage?.id === messageId) {
      nextThread = { ...thread, lastMessage: nextMsg };
    }
    // Clear the pin if the pinned message was just deleted.
    if (thread.pinnedMessageId === messageId) {
      nextThread = { ...(nextThread ?? thread), pinnedMessageId: undefined };
    }
  }
  const nextThreads = nextThread ? { ...state.threads, [peer]: nextThread } : state.threads;
  persistFromState({ messagesByPeer: nextByPeer, threads: nextThreads });
  return { messagesByPeer: nextByPeer, threads: nextThreads };
}

function applyReceiptState(
  state: ChatsState,
  peer: Phone,
  op: "delivered" | "read",
  upToCreatedAt: number,
  ackAt: number,
  myPhone: Phone,
): Partial<ChatsState> {
  const list = state.messagesByPeer[peer];
  if (!list) return {};
  let changed = false;
  const nextList = list.map((m) => {
    // Receipts are about MY messages to peer — i.e. messages where
    // ``from`` is me. We flip deliveredAt / readAt for the right side.
    if (m.from !== myPhone) return m;
    if (m.createdAt > upToCreatedAt) return m;
    if (op === "delivered" && !m.deliveredAt) {
      changed = true;
      return { ...m, deliveredAt: ackAt };
    }
    if (op === "read" && !m.readAt) {
      changed = true;
      // ``read`` implies ``delivered`` — make sure both are set.
      return { ...m, readAt: ackAt, deliveredAt: m.deliveredAt ?? ackAt };
    }
    return m;
  });
  if (!changed) return {};
  const nextByPeer = { ...state.messagesByPeer, [peer]: nextList };
  persistFromState({ messagesByPeer: nextByPeer, threads: state.threads });
  return { messagesByPeer: nextByPeer };
}

function persistFromState(shape: PersistedShape) {
  if (!storageKey) return;
  writePersisted(storageKey, shape);
}

/** Pull recent history from the backend and feed each message through
 *  ``appendMessageState``. The reducer dedupes on ``id`` so anything
 *  we already have in localStorage is a no-op. Best-effort: if the
 *  fetch fails or the backend isn't bound, we silently stick with the
 *  cache.
 *
 *  Importantly, ``message.from === me.phone`` cases are still appended
 *  on OUR side too — that's how we hydrate the "sent from another
 *  device" path. The peer attribution is the OTHER phone in the pair. */
async function backfillFromServer(
  me: User,
  set: (fn: (s: ChatsState) => Partial<ChatsState>) => void,
): Promise<void> {
  const rows = await fetchRecentMessages(me.phone, 500);
  if (rows.length === 0) return;
  for (const msg of rows) {
    const peer = msg.from === me.phone ? msg.to : msg.from;
    set((s) => appendMessageState(s, msg, peer));
  }
}

function handleIncoming(
  event: RealtimeEvent,
  set: (fn: (s: ChatsState) => Partial<ChatsState>) => void,
  get: () => ChatsState,
): void {
  if (!activeMe) return;

  if (event.kind === "message") {
    const msg = event.message;
    if (msg.to !== activeMe.phone) return;
    if (msg.from === activeMe.phone) return;
    const peer = msg.from;
    set((s) => appendMessageState(s, msg, peer, event.senderProfile, true));
    publish({
      kind: "receipt",
      from: activeMe.phone,
      to: msg.from,
      op: "delivered",
      upToCreatedAt: msg.createdAt,
      ackAt: Date.now(),
    });
    // Notification + sound, conditioned on:
    //  - thread is not muted
    //  - the user isn't actively looking at this thread + a focused tab
    //  - browser tab is hidden OR a different thread is active
    const state = get();
    const thread = state.threads[peer];
    const isMuted = !!thread?.muted;
    const focused =
      typeof document !== "undefined" && document.visibilityState === "visible";
    const lookingHere = state.activePeer === peer && focused;
    if (!isMuted && !lookingHere) {
      const title = event.senderProfile?.displayName ?? thread?.peerName ?? "New message";
      const body = msg.text || (msg.attachments?.length ? "📎 attachment" : "");
      fireDesktopNotification({ title, body });
      chime();
    }
    return;
  }

  if (event.kind === "typing") {
    if (event.to !== activeMe.phone) return;
    const peer = event.from;
    set((s) => {
      const next = new Set(s.typingPeers);
      if (event.isTyping) next.add(peer);
      else next.delete(peer);
      return { typingPeers: next };
    });
    const existingTimer = typingTimers.get(peer);
    if (existingTimer) clearTimeout(existingTimer);
    if (event.isTyping) {
      typingTimers.set(
        peer,
        setTimeout(() => {
          set((s) => {
            const next = new Set(s.typingPeers);
            next.delete(peer);
            return { typingPeers: next };
          });
          typingTimers.delete(peer);
        }, TYPING_CLEAR_MS),
      );
    }
    return;
  }

  if (event.kind === "reaction") {
    if (event.to !== activeMe.phone && event.from !== activeMe.phone) return;
    const peer = event.from === activeMe.phone ? event.to : event.from;
    if (event.reactor === activeMe.phone) return;
    set((s) =>
      applyReactionState(s, peer, event.messageId, event.emoji, event.reactor, event.op),
    );
    return;
  }

  if (event.kind === "edit") {
    if (event.to !== activeMe.phone && event.from !== activeMe.phone) return;
    const peer = event.from === activeMe.phone ? event.to : event.from;
    // Skip own echoes — already applied locally.
    if (event.from === activeMe.phone) return;
    set((s) => applyEditState(s, peer, event.messageId, event.text, event.editedAt));
    return;
  }

  if (event.kind === "delete") {
    if (event.to !== activeMe.phone && event.from !== activeMe.phone) return;
    const peer = event.from === activeMe.phone ? event.to : event.from;
    if (event.from === activeMe.phone) return;
    set((s) => applyDeleteState(s, peer, event.messageId, event.deletedAt));
    return;
  }

  if (event.kind === "receipt") {
    if (event.to !== activeMe.phone) return;
    const peer = event.from;
    set((s) =>
      applyReceiptState(s, peer, event.op, event.upToCreatedAt, event.ackAt, activeMe?.phone ?? ""),
    );
    return;
  }

  if (event.kind === "presence") {
    set((s) => ({
      presenceByPhone: {
        ...s.presenceByPhone,
        [event.phone]: { online: event.online, lastSeen: event.lastSeen },
      },
    }));
    return;
  }
}
