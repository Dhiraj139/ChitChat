/**
 * Domain types for ChitChat.
 */

export type Phone = string;
export type UserId = string;

export interface User {
  phone: Phone;
  userId: UserId;
  displayName: string;
  avatarSeed: string;
  createdAt: number;
  /** Phase 6 — user-set status text (e.g. "🌴 vacationing"). Capped at
   *  80 chars on the server. ``null`` / undefined when the user has
   *  never set one. Hitchhikes on the senderProfile field of register /
   *  message envelopes so peers see fresh status when they interact. */
  status?: string | null;
}

export interface ReplySnapshot {
  messageId: string;
  text: string;
  fromUserId: UserId;
  fromDisplayName?: string;
}

export type Reactions = Record<string, Phone[]>;

export interface Attachment {
  /** Stable id so React keys are stable across re-renders. Generated
   *  client-side for Phase 1-3 inline attachments; server-side from
   *  Phase 4 onwards. */
  id: string;
  kind: "image" | "file";
  /** Original filename for ``file`` kind; useful for downloads. */
  name?: string;
  mime: string;
  size: number;
  /** Phase 4: relative URL pointing at the Worker proxy that streams
   *  the bytes from R2. The client resolves against PARTY_HOST before
   *  rendering. ``undefined`` for Phase 1-3 inline attachments. */
  url?: string;
  /** Phase 1-3 legacy: data URL (``data:image/png;base64,…``). The
   *  attachment renderer prefers ``url`` when present and falls back
   *  to ``dataUrl`` so old messages keep displaying. */
  dataUrl?: string;
  width?: number;
  height?: number;
}

export interface Message {
  id: string;
  from: Phone;
  to: Phone;
  text: string;
  createdAt: number;
  status?: "sending" | "delivered" | "failed";
  replyTo?: ReplySnapshot;
  reactions?: Reactions;
  editedAt?: number;
  deletedAt?: number;
  deliveredAt?: number;
  readAt?: number;
  /** Optional payload. ``image`` and ``file`` attachments render under
   *  the text. Multi-attachment messages are supported but the composer
   *  caps at 4 per envelope to keep total payload bounded. */
  attachments?: Attachment[];
  /** Forwarded-from indicator. Snapshot of the original sender so the
   *  receiver can render "Forwarded from @userId" above the bubble
   *  without a separate lookup. */
  forwardedFrom?: {
    fromUserId: UserId;
    fromDisplayName?: string;
  };
}

export interface ChatThread {
  peer: Phone;
  peerName?: string;
  peerUserId?: UserId;
  peerAvatarSeed?: string;
  /** Phase 6 — last status text we saw from the peer, snapshotted from
   *  inbound ``senderProfile`` payloads. ``undefined`` until the peer
   *  shows up with a status. */
  peerStatus?: string | null;
  lastMessage?: Message;
  unreadCount: number;
  muted?: boolean;
  /** id of the message currently pinned at the top of this thread. One
   *  pin per thread (replaces previous pin). */
  pinnedMessageId?: string;
}

export interface SenderProfile {
  phone: Phone;
  userId: UserId;
  displayName: string;
  avatarSeed: string;
  /** Phase 6 — see ``User.status``. */
  status?: string | null;
}

/** Per-peer presence we track from inbound ``presence`` envelopes.
 *  ``online: true`` while the peer's socket is connected; on disconnect
 *  we capture ``lastSeen`` and flip to ``online: false``. */
export interface Presence {
  online: boolean;
  lastSeen?: number;
}

/** Wire-format envelopes. */
export type RealtimeEvent =
  | { kind: "message"; message: Message; senderProfile?: SenderProfile }
  | { kind: "typing"; from: Phone; to: Phone; isTyping: boolean }
  | {
      kind: "reaction";
      messageId: string;
      from: Phone;
      to: Phone;
      reactor: Phone;
      emoji: string;
      op: "add" | "remove";
    }
  | { kind: "register"; profile: SenderProfile }
  | { kind: "search"; requestId: string; userId: UserId }
  | { kind: "searchResult"; requestId: string; user: SenderProfile | null }
  /** Sender edits a message they previously sent. The receiver replaces
   *  the message text and stamps ``editedAt``. */
  | {
      kind: "edit";
      messageId: string;
      from: Phone;
      to: Phone;
      text: string;
      editedAt: number;
    }
  /** Sender deletes a message they previously sent (soft tombstone). */
  | { kind: "delete"; messageId: string; from: Phone; to: Phone; deletedAt: number }
  /** Recipient acknowledges receipt of every message in a thread up to
   *  (and including) ``upToCreatedAt``. The sender flips deliveredAt /
   *  readAt on the affected messages based on ``op``. Batched per
   *  thread-open or per-inbound-message instead of per-message to keep
   *  envelope volume sane. */
  | {
      kind: "receipt";
      from: Phone;
      to: Phone;
      op: "delivered" | "read";
      upToCreatedAt: number;
      ackAt: number;
    }
  /** Per-peer presence change. Emitted by the server on connect /
   *  disconnect for any phone that another connected client has chatted
   *  with at least once in the current session. */
  | {
      kind: "presence";
      phone: Phone;
      online: boolean;
      lastSeen?: number;
    }
  /** Client → server: subscribe to presence updates for a set of phones
   *  (typically the user's chat-list peers on connect). */
  | { kind: "presenceSubscribe"; phones: Phone[] };
