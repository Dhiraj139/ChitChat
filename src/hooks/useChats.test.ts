import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Attachment, Message, RealtimeEvent, SenderProfile, User } from "../types.js";

/* ──────────────────────────────────────────────────────────────────────
 *  Mocks.
 *
 *  The realtime module opens WebSockets + BroadcastChannels on import,
 *  which is fine in jsdom but means tests can't observe outbound
 *  publishes. Replace the module with vi.fn() stubs and capture every
 *  ``publish`` call to assert wire-shape correctness.
 *
 *  ``backend-api`` is mocked to keep tests independent of HTTP — only
 *  ``init`` calls it via ``backfillFromServer`` and we want that to
 *  resolve to []. The notify module is muted so tests don't try to
 *  open audio contexts.
 * ────────────────────────────────────────────────────────────────── */

vi.mock("../lib/realtime.js", () => ({
  publish: vi.fn(),
  connect: vi.fn(),
  disconnect: vi.fn(),
  subscribe: vi.fn(() => () => {}),
  subscribePresence: vi.fn(),
  searchByUserId: vi.fn(async () => null),
}));
vi.mock("../lib/backend-api.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../lib/backend-api.js");
  return {
    ...actual,
    fetchRecentMessages: vi.fn(async () => []),
    fetchMessagesBetween: vi.fn(async () => []),
  };
});
vi.mock("../lib/notify.js", () => ({
  fireDesktopNotification: vi.fn(),
  chime: vi.fn(),
  readConsent: vi.fn(() => "off"),
  writeConsent: vi.fn(),
  requestNotifyPermission: vi.fn(async () => "denied"),
}));

import { stripLocalPreviewUrls, useChats } from "./useChats.js";
import { publish, subscribe } from "../lib/realtime.js";

const me: User = {
  phone: "+91A",
  userId: "alice",
  displayName: "Alice",
  avatarSeed: "alice-seed",
  createdAt: 0,
  status: null,
};

const PEER = "+91B";

function resetStore() {
  // Cancel any prior init + clear localStorage so persisted blobs from a
  // previous test don't leak. Then reset state manually to a known shape.
  useChats.getState().destroy();
  if (typeof window !== "undefined") window.localStorage.clear();
  useChats.setState({
    messagesByPeer: {},
    threads: {},
    typingPeers: new Set(),
    presenceByPhone: {},
    activePeer: null,
  });
}

/** Pull the listener that ``init`` installed on the realtime bus so
 *  tests can deliver synthetic envelopes to ``handleIncoming``. */
function getIncomingHandler(): (event: RealtimeEvent) => void {
  const mock = subscribe as unknown as { mock: { calls: [(event: RealtimeEvent) => void][] } };
  const lastCall = mock.mock.calls[mock.mock.calls.length - 1];
  if (!lastCall) throw new Error("subscribe was never called");
  return lastCall[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
});
afterEach(() => {
  resetStore();
});

/* ──────────────────────────────────────────────────────────────────────
 *  stripLocalPreviewUrls — pure helper
 * ────────────────────────────────────────────────────────────────── */

describe("stripLocalPreviewUrls", () => {
  it("returns the input array reference when nothing matches", () => {
    const atts: Attachment[] = [
      { id: "a", kind: "image", mime: "image/png", size: 10, url: "/path" },
    ];
    expect(stripLocalPreviewUrls(atts)).toBe(atts);
  });

  it("strips blob: dataUrl but keeps other fields", () => {
    const atts: Attachment[] = [
      {
        id: "a",
        kind: "image",
        mime: "image/png",
        size: 10,
        url: "/blob/a",
        dataUrl: "blob:http://localhost/123",
        width: 800,
        height: 600,
      },
    ];
    const stripped = stripLocalPreviewUrls(atts);
    expect(stripped[0]?.dataUrl).toBeUndefined();
    expect(stripped[0]?.url).toBe("/blob/a");
    expect(stripped[0]?.width).toBe(800);
  });

  it("preserves legacy data: URLs (Phase 1-3 messages)", () => {
    const atts: Attachment[] = [
      {
        id: "a",
        kind: "image",
        mime: "image/png",
        size: 10,
        dataUrl: "data:image/png;base64,abc",
      },
    ];
    expect(stripLocalPreviewUrls(atts)[0]?.dataUrl).toBe("data:image/png;base64,abc");
  });

  it("handles empty input", () => {
    expect(stripLocalPreviewUrls([])).toEqual([]);
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  init / destroy lifecycle
 * ────────────────────────────────────────────────────────────────── */

describe("init / destroy", () => {
  it("subscribes to the realtime bus on init", () => {
    useChats.getState().init(me);
    expect(subscribe).toHaveBeenCalledOnce();
  });

  it("destroy clears state", () => {
    useChats.getState().init(me);
    useChats.getState().openThread(PEER);
    expect(Object.keys(useChats.getState().threads)).toContain(PEER);
    useChats.getState().destroy();
    expect(useChats.getState().threads).toEqual({});
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  send funnel
 * ────────────────────────────────────────────────────────────────── */

describe("send", () => {
  beforeEach(() => useChats.getState().init(me));

  it("optimistically appends the message and broadcasts it", () => {
    useChats.getState().send(PEER, "hello", me);
    const msgs = useChats.getState().messagesByPeer[PEER] ?? [];
    expect(msgs).toHaveLength(1);
    expect(msgs[0]?.from).toBe(me.phone);
    expect(msgs[0]?.to).toBe(PEER);
    expect(msgs[0]?.text).toBe("hello");
    expect(publish).toHaveBeenCalledOnce();
    const env = (publish as unknown as { mock: { calls: [RealtimeEvent][] } })
      .mock.calls[0]?.[0];
    expect(env?.kind).toBe("message");
  });

  it("no-ops on empty text + no attachments", () => {
    useChats.getState().send(PEER, "   ", me);
    expect(useChats.getState().messagesByPeer[PEER]).toBeUndefined();
    expect(publish).not.toHaveBeenCalled();
  });

  it("strips blob: dataUrl before persisting and broadcasting", () => {
    const attachments: Attachment[] = [
      {
        id: "att1",
        kind: "image",
        mime: "image/png",
        size: 100,
        url: "/api/attachments/att1/blob",
        dataUrl: "blob:http://localhost/xyz",
      },
    ];
    useChats.getState().send(PEER, "with image", me, { attachments });
    const stored = useChats.getState().messagesByPeer[PEER]?.[0]?.attachments?.[0];
    expect(stored?.dataUrl).toBeUndefined();
    expect(stored?.url).toBe("/api/attachments/att1/blob");
    const env = (publish as unknown as { mock: { calls: [RealtimeEvent][] } })
      .mock.calls[0]?.[0];
    if (env?.kind !== "message") throw new Error("expected message");
    expect(env.message.attachments?.[0]?.dataUrl).toBeUndefined();
  });

  it("attaches the sender's status to the published senderProfile", () => {
    const meWithStatus = { ...me, status: "🌴 vacationing" };
    useChats.getState().send(PEER, "hi", meWithStatus);
    const env = (publish as unknown as { mock: { calls: [RealtimeEvent][] } })
      .mock.calls[0]?.[0];
    if (env?.kind !== "message") throw new Error("expected message");
    expect(env.senderProfile?.status).toBe("🌴 vacationing");
  });

  it("threads the optional replyTo + forwardedFrom fields", () => {
    useChats.getState().send(PEER, "reply", me, {
      replyTo: { messageId: "parent", text: "earlier", fromUserId: "bob" },
      forwardedFrom: { fromUserId: "carol", fromDisplayName: "Carol" },
    });
    const msg = useChats.getState().messagesByPeer[PEER]?.[0];
    expect(msg?.replyTo?.messageId).toBe("parent");
    expect(msg?.forwardedFrom?.fromUserId).toBe("carol");
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  toggleReaction
 * ────────────────────────────────────────────────────────────────── */

describe("toggleReaction", () => {
  beforeEach(() => {
    useChats.getState().init(me);
    useChats.getState().send(PEER, "react to me", me);
  });

  function firstMessageId(): string {
    return useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
  }

  it("adds a reaction when none exists", () => {
    useChats.getState().toggleReaction(PEER, firstMessageId(), "❤️", me);
    const reactions = useChats.getState().messagesByPeer[PEER]?.[0]?.reactions;
    expect(reactions?.["❤️"]).toEqual([me.phone]);
  });

  it("removes the reaction on second toggle", () => {
    const id = firstMessageId();
    useChats.getState().toggleReaction(PEER, id, "❤️", me);
    useChats.getState().toggleReaction(PEER, id, "❤️", me);
    const reactions = useChats.getState().messagesByPeer[PEER]?.[0]?.reactions;
    expect(reactions?.["❤️"]).toBeUndefined();
  });

  it("publishes the wire envelope on each toggle", () => {
    useChats.getState().toggleReaction(PEER, firstMessageId(), "🎉", me);
    const calls = (publish as unknown as { mock: { calls: [RealtimeEvent][] } }).mock.calls;
    const reactionEnv = calls.find((c) => c[0].kind === "reaction");
    expect(reactionEnv).toBeDefined();
    if (reactionEnv?.[0].kind === "reaction") {
      expect(reactionEnv[0].emoji).toBe("🎉");
      expect(reactionEnv[0].op).toBe("add");
    }
  });

  it("is a no-op for missing message", () => {
    expect(() =>
      useChats.getState().toggleReaction(PEER, "missing", "❤️", me),
    ).not.toThrow();
    expect((publish as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(1);
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  editMessage / deleteMessage
 * ────────────────────────────────────────────────────────────────── */

describe("editMessage", () => {
  beforeEach(() => {
    useChats.getState().init(me);
    useChats.getState().send(PEER, "original", me);
  });

  function firstId() {
    return useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
  }

  it("updates the text and stamps editedAt", () => {
    useChats.getState().editMessage(PEER, firstId(), "edited", me);
    const msg = useChats.getState().messagesByPeer[PEER]?.[0];
    expect(msg?.text).toBe("edited");
    expect(typeof msg?.editedAt).toBe("number");
  });

  it("refuses to edit if not the author", () => {
    const them: User = { ...me, phone: "+91X" };
    useChats.getState().editMessage(PEER, firstId(), "hijacked", them);
    expect(useChats.getState().messagesByPeer[PEER]?.[0]?.text).toBe("original");
  });

  it("no-ops on empty / whitespace input", () => {
    useChats.getState().editMessage(PEER, firstId(), "   ", me);
    expect(useChats.getState().messagesByPeer[PEER]?.[0]?.text).toBe("original");
  });
});

describe("deleteMessage", () => {
  beforeEach(() => {
    useChats.getState().init(me);
    useChats.getState().send(PEER, "doomed", me);
  });

  it("tombstones the message (text cleared, deletedAt set, reactions dropped)", () => {
    const id = useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
    useChats.getState().toggleReaction(PEER, id, "👍", me);
    useChats.getState().deleteMessage(PEER, id, me);
    const msg = useChats.getState().messagesByPeer[PEER]?.[0];
    expect(msg?.text).toBe("");
    expect(typeof msg?.deletedAt).toBe("number");
    expect(msg?.reactions).toBeUndefined();
  });

  it("refuses to delete another user's message", () => {
    const them: User = { ...me, phone: "+91X" };
    const id = useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
    useChats.getState().deleteMessage(PEER, id, them);
    expect(useChats.getState().messagesByPeer[PEER]?.[0]?.deletedAt).toBeUndefined();
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  forwardMessage
 * ────────────────────────────────────────────────────────────────── */

describe("forwardMessage", () => {
  beforeEach(() => {
    useChats.getState().init(me);
    useChats.getState().send(PEER, "original", me, {
      attachments: [
        { id: "att", kind: "image", mime: "image/png", size: 1, url: "/x" },
      ],
    });
  });

  it("re-sends to the destination peer with forwardedFrom set", () => {
    const id = useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
    const DEST = "+91C";
    useChats.getState().forwardMessage(PEER, id, DEST, me);
    const sent = useChats.getState().messagesByPeer[DEST]?.[0];
    expect(sent?.forwardedFrom?.fromUserId).toBe(me.userId);
    expect(sent?.attachments?.[0]?.id).toBe("att");
  });

  it("refuses to forward a deleted (tombstone) message", () => {
    const id = useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
    useChats.getState().deleteMessage(PEER, id, me);
    const DEST = "+91C";
    useChats.getState().forwardMessage(PEER, id, DEST, me);
    expect(useChats.getState().messagesByPeer[DEST]).toBeUndefined();
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  markThreadRead
 * ────────────────────────────────────────────────────────────────── */

describe("markThreadRead", () => {
  beforeEach(() => useChats.getState().init(me));

  it("publishes a read receipt with the latest inbound timestamp", () => {
    // Inject two inbound messages via handleIncoming so they're truly
    // peer-from-me with proper createdAt values.
    const handler = getIncomingHandler();
    const profile: SenderProfile = {
      phone: PEER,
      userId: "bob",
      displayName: "Bob",
      avatarSeed: "bob-seed",
    };
    const m1: Message = {
      id: "m1",
      from: PEER,
      to: me.phone,
      text: "hi",
      createdAt: 1000,
    };
    const m2: Message = {
      id: "m2",
      from: PEER,
      to: me.phone,
      text: "again",
      createdAt: 2000,
    };
    handler({ kind: "message", message: m1, senderProfile: profile });
    handler({ kind: "message", message: m2, senderProfile: profile });

    (publish as unknown as { mockClear: () => void }).mockClear();
    useChats.getState().markThreadRead(PEER, me);

    const env = (publish as unknown as { mock: { calls: [RealtimeEvent][] } })
      .mock.calls[0]?.[0];
    if (env?.kind !== "receipt") throw new Error("expected receipt");
    expect(env.op).toBe("read");
    expect(env.upToCreatedAt).toBe(2000);
    expect(env.to).toBe(PEER);
  });

  it("no-ops when the thread has no inbound messages", () => {
    useChats.getState().send(PEER, "only mine", me);
    (publish as unknown as { mockClear: () => void }).mockClear();
    useChats.getState().markThreadRead(PEER, me);
    expect((publish as unknown as { mock: { calls: unknown[] } }).mock.calls).toHaveLength(0);
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  togglePin / toggleMute / openThread
 * ────────────────────────────────────────────────────────────────── */

describe("thread state mutations", () => {
  beforeEach(() => {
    useChats.getState().init(me);
    useChats.getState().send(PEER, "msg", me);
  });

  it("togglePin sets and clears pinnedMessageId", () => {
    const id = useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
    useChats.getState().togglePin(PEER, id);
    expect(useChats.getState().threads[PEER]?.pinnedMessageId).toBe(id);
    useChats.getState().togglePin(PEER, id);
    expect(useChats.getState().threads[PEER]?.pinnedMessageId).toBeUndefined();
  });

  it("toggleMute flips the boolean", () => {
    useChats.getState().toggleMute(PEER);
    expect(useChats.getState().threads[PEER]?.muted).toBe(true);
    useChats.getState().toggleMute(PEER);
    expect(useChats.getState().threads[PEER]?.muted).toBe(false);
  });

  it("openThread merges peer profile into the thread without losing existing fields", () => {
    useChats.getState().openThread(PEER, { displayName: "Bob", userId: "bob" });
    expect(useChats.getState().threads[PEER]?.peerName).toBe("Bob");
    expect(useChats.getState().threads[PEER]?.peerUserId).toBe("bob");
  });
});

/* ──────────────────────────────────────────────────────────────────────
 *  incoming envelopes (handleIncoming via the realtime subscribe)
 * ────────────────────────────────────────────────────────────────── */

describe("handleIncoming", () => {
  beforeEach(() => useChats.getState().init(me));

  it("appends an inbound message and bumps unread", () => {
    const handler = getIncomingHandler();
    const msg: Message = {
      id: "in1",
      from: PEER,
      to: me.phone,
      text: "hi",
      createdAt: 10,
    };
    handler({ kind: "message", message: msg });
    expect(useChats.getState().messagesByPeer[PEER]?.length).toBe(1);
    expect(useChats.getState().threads[PEER]?.unreadCount).toBe(1);
  });

  it("ignores messages addressed to a different phone", () => {
    const handler = getIncomingHandler();
    handler({
      kind: "message",
      message: {
        id: "x",
        from: "+91X",
        to: "+91Y",
        text: "not for me",
        createdAt: 0,
      },
    });
    expect(useChats.getState().messagesByPeer["+91X"]).toBeUndefined();
  });

  it("snapshots peer status from the senderProfile onto the thread", () => {
    const handler = getIncomingHandler();
    handler({
      kind: "message",
      message: { id: "s1", from: PEER, to: me.phone, text: "hi", createdAt: 0 },
      senderProfile: {
        phone: PEER,
        userId: "bob",
        displayName: "Bob",
        avatarSeed: "bob-seed",
        status: "📚 reading",
      },
    });
    expect(useChats.getState().threads[PEER]?.peerStatus).toBe("📚 reading");
  });

  it("typing event adds + removes the peer from typingPeers", () => {
    const handler = getIncomingHandler();
    handler({ kind: "typing", from: PEER, to: me.phone, isTyping: true });
    expect(useChats.getState().typingPeers.has(PEER)).toBe(true);
    handler({ kind: "typing", from: PEER, to: me.phone, isTyping: false });
    expect(useChats.getState().typingPeers.has(PEER)).toBe(false);
  });

  it("reaction event applies to messagesByPeer", () => {
    const handler = getIncomingHandler();
    // Seed an inbound message that the peer is about to react to.
    handler({
      kind: "message",
      message: { id: "r1", from: PEER, to: me.phone, text: "x", createdAt: 0 },
    });
    handler({
      kind: "reaction",
      messageId: "r1",
      from: PEER,
      to: me.phone,
      reactor: PEER,
      emoji: "👍",
      op: "add",
    });
    const reactions = useChats.getState().messagesByPeer[PEER]?.[0]?.reactions;
    expect(reactions?.["👍"]).toEqual([PEER]);
  });

  it("ignores reaction echoes from yourself", () => {
    const handler = getIncomingHandler();
    useChats.getState().send(PEER, "x", me);
    const id = useChats.getState().messagesByPeer[PEER]?.[0]?.id ?? "";
    handler({
      kind: "reaction",
      messageId: id,
      from: me.phone,
      to: PEER,
      reactor: me.phone,
      emoji: "🎉",
      op: "add",
    });
    // Echo doesn't apply — we don't re-react on top of our own optimistic state.
    const reactions = useChats.getState().messagesByPeer[PEER]?.[0]?.reactions;
    expect(reactions?.["🎉"]).toBeUndefined();
  });

  it("receipt event flips deliveredAt + readAt on my outbound messages", () => {
    const handler = getIncomingHandler();
    useChats.getState().send(PEER, "x", me);
    const sentAt =
      useChats.getState().messagesByPeer[PEER]?.[0]?.createdAt ?? 0;
    handler({
      kind: "receipt",
      from: PEER,
      to: me.phone,
      op: "read",
      upToCreatedAt: sentAt,
      ackAt: sentAt + 1000,
    });
    const msg = useChats.getState().messagesByPeer[PEER]?.[0];
    expect(msg?.readAt).toBe(sentAt + 1000);
    expect(msg?.deliveredAt).toBe(sentAt + 1000); // read implies delivered
  });

  it("presence event updates presenceByPhone", () => {
    const handler = getIncomingHandler();
    handler({ kind: "presence", phone: PEER, online: true });
    expect(useChats.getState().presenceByPhone[PEER]?.online).toBe(true);
    handler({ kind: "presence", phone: PEER, online: false, lastSeen: 1234 });
    expect(useChats.getState().presenceByPhone[PEER]?.online).toBe(false);
    expect(useChats.getState().presenceByPhone[PEER]?.lastSeen).toBe(1234);
  });
});
