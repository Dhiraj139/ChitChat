import { AnimatePresence, motion } from "framer-motion";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAuth } from "../hooks/useAuth.js";
import { useChats } from "../hooks/useChats.js";
import { blockPhone } from "../lib/backend-api.js";
import { formatChatTime, formatPhone, groupBubbles } from "../lib/utils.js";
import type { Message, Phone, Presence, ReplySnapshot } from "../types.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import { ComposeBar } from "./ComposeBar.js";
import { ForwardPicker } from "./ForwardPicker.js";
import { ImageLightbox } from "./ImageLightbox.js";
import { MessageBubble, TypingBubble } from "./MessageBubble.js";
import { UserAvatar } from "./ui/Avatar.js";

interface ChatViewProps {
  peer: Phone;
  onBack: () => void;
  /** Called by ForwardPicker so the user can hop into a different
   *  thread after sending the forwarded copy. */
  onSelectPeer?: (peer: Phone) => void;
  /** Phase 7 — toggle the right-rail peer profile panel. */
  onToggleProfile?: () => void;
  profileOpen?: boolean;
}

const EMPTY_MESSAGES: Message[] = [];

export function ChatView({
  peer,
  onBack,
  onSelectPeer,
  onToggleProfile,
  profileOpen,
}: ChatViewProps) {
  const me = useAuth((s) => s.me);
  if (!me) return null;

  const messagesRaw = useChats((s) => s.messagesByPeer[peer]);
  const messages = messagesRaw ?? EMPTY_MESSAGES;
  const thread = useChats((s) => s.threads[peer]);
  const typing = useChats((s) => s.typingPeers.has(peer));
  const presence: Presence | undefined = useChats((s) => s.presenceByPhone[peer]);
  const send = useChats((s) => s.send);
  const toggleReaction = useChats((s) => s.toggleReaction);
  const editMessage = useChats((s) => s.editMessage);
  const deleteMessage = useChats((s) => s.deleteMessage);
  const togglePin = useChats((s) => s.togglePin);
  const forwardMessage = useChats((s) => s.forwardMessage);
  const markThreadRead = useChats((s) => s.markThreadRead);
  const toggleMute = useChats((s) => s.toggleMute);
  const setActivePeer = useChats((s) => s.setActivePeer);
  const emitTyping = useChats((s) => s.emitTyping);
  const openThread = useChats((s) => s.openThread);

  const listRef = useRef<HTMLDivElement>(null);
  const wasNearBottomRef = useRef(true);
  const [replyTo, setReplyTo] = useState<ReplySnapshot | null>(null);
  const [editing, setEditing] = useState<Message | null>(null);
  const [forwardingMsg, setForwardingMsg] = useState<Message | null>(null);
  const [lightbox, setLightbox] = useState<{ url: string; name?: string } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    openThread(peer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peer]);

  // Track active-peer in the chats store so notifications know whether
  // to suppress on inbound. Cleared on unmount.
  useEffect(() => {
    setActivePeer(peer);
    return () => setActivePeer(null);
  }, [peer, setActivePeer]);

  useEffect(() => {
    setReplyTo(null);
    setEditing(null);
    setSearchOpen(false);
    setSearchQuery("");
  }, [peer]);

  useEffect(() => {
    markThreadRead(peer, me);
  }, [peer, messages.length, markThreadRead, me]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    function onScroll() {
      if (!el) return;
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      wasNearBottomRef.current = distanceFromBottom < 120;
    }
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    if (!wasNearBottomRef.current && messages.length > 0) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [messages.length, typing]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "auto" });
    wasNearBottomRef.current = true;
  }, [peer]);

  // Cmd/Ctrl+F → opens the in-thread search.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setSearchOpen((v) => !v);
      }
      if (e.key === "Escape" && searchOpen) {
        setSearchOpen(false);
        setSearchQuery("");
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [searchOpen]);

  const handleReplyTrigger = useCallback(
    (msg: Message) => {
      const fromUserId = msg.from === me.phone ? me.userId : (thread?.peerUserId ?? msg.from);
      const fromDisplayName = msg.from === me.phone ? me.displayName : thread?.peerName;
      setReplyTo({ messageId: msg.id, text: msg.text, fromUserId, fromDisplayName });
      setEditing(null);
    },
    [me.phone, me.userId, me.displayName, thread?.peerUserId, thread?.peerName],
  );

  const handleEditTrigger = useCallback(
    (msg: Message) => {
      if (msg.from !== me.phone) return;
      setEditing(msg);
      setReplyTo(null);
    },
    [me.phone],
  );

  const handleDelete = useCallback(
    (messageId: string) => {
      if (window.confirm("Delete this message for everyone?")) {
        deleteMessage(peer, messageId, me);
      }
    },
    [deleteMessage, peer, me],
  );

  const handleJumpToReplyParent = useCallback((parentId: string) => {
    const el = listRef.current?.querySelector(`[data-message-id="${parentId}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.add("ring-2", "ring-brand", "ring-offset-2", "ring-offset-canvas");
    setTimeout(() => {
      el.classList.remove("ring-2", "ring-brand", "ring-offset-2", "ring-offset-canvas");
    }, 1400);
  }, []);

  const peerName = thread?.peerName ?? (thread?.peerUserId ? `@${thread.peerUserId}` : formatPhone(peer));
  const peerAvatarSeed = thread?.peerAvatarSeed ?? thread?.peerUserId ?? peer;
  const presenceLabel = useMemo(
    () => formatPresence(typing, presence, thread?.peerUserId),
    [typing, presence, thread?.peerUserId],
  );
  const bubbleGroups = useMemo(() => groupBubbles(messages), [messages]);

  // Search filter — case-insensitive match against text + attachment
  // names. Pure derivation; doesn't touch the store.
  const search = searchQuery.trim().toLowerCase();
  const matchedIds = useMemo(() => {
    if (!search) return null;
    const matches = new Set<string>();
    for (const m of messages) {
      if (m.deletedAt) continue;
      if (m.text.toLowerCase().includes(search)) matches.add(m.id);
      else if (m.attachments?.some((a) => (a.name ?? "").toLowerCase().includes(search))) {
        matches.add(m.id);
      }
    }
    return matches;
  }, [messages, search]);

  const pinned = thread?.pinnedMessageId
    ? messages.find((m) => m.id === thread.pinnedMessageId)
    : undefined;

  return (
    <section className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <header className="flex items-center gap-3 border-b px-5 py-3">
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to chat list"
          className="grid h-9 w-9 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground md:hidden"
        >
          <BackIcon />
        </button>
        <div className="relative shrink-0">
          <UserAvatar name={peerName} seed={peerAvatarSeed} size={40} />
          {presence?.online && (
            <span
              aria-hidden
              className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-background bg-emerald-500"
            />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-foreground">{peerName}</div>
          <div className="truncate text-xs text-muted-foreground">
            {thread?.peerStatus
              ? (
                <>
                  <span>{thread.peerStatus}</span>
                  <span className="px-1.5 opacity-50">·</span>
                  <span>{presenceLabel}</span>
                </>
              )
              : presenceLabel}
          </div>
        </div>
        <button
          type="button"
          onClick={() => setSearchOpen((v) => !v)}
          aria-label="Search messages"
          aria-pressed={searchOpen}
          className={`grid h-9 w-9 place-items-center rounded-md transition-colors ${
            searchOpen ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"
          }`}
        >
          <SearchIcon />
        </button>
        {onToggleProfile && (
          <button
            type="button"
            onClick={onToggleProfile}
            aria-label={profileOpen ? "Hide profile" : "Show profile"}
            aria-pressed={profileOpen}
            className={`hidden h-9 w-9 place-items-center rounded-md transition-colors lg:grid ${
              profileOpen ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <InfoIcon />
          </button>
        )}
        <HeaderMenu
          peer={peer}
          peerName={peerName}
          muted={!!thread?.muted}
          onToggleMute={() => toggleMute(peer)}
        />
      </header>

      {/* In-thread search */}
      <AnimatePresence initial={false}>
        {searchOpen && (
          <motion.div
            key="search"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ type: "spring", stiffness: 360, damping: 30 }}
            className="overflow-hidden border-b border-line bg-canvas/80 px-4 py-2 backdrop-blur"
          >
            <input
              autoFocus
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search in this chat…"
              className="w-full rounded-full border border-line bg-surface px-3 py-1.5 text-[12px] text-ink placeholder:text-faint focus:border-brand focus:bg-elevated"
            />
            {search && matchedIds && (
              <div className="mt-1 px-2 text-[11px] text-muted">
                {matchedIds.size === 0
                  ? "No matches in this chat."
                  : `${matchedIds.size} match${matchedIds.size === 1 ? "" : "es"}`}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Pinned message pill */}
      {pinned && !searchOpen && (
        <button
          type="button"
          onClick={() => handleJumpToReplyParent(pinned.id)}
          className="flex items-center gap-2 border-b border-line bg-brand/5 px-4 py-2 text-left text-[12px] hover:bg-brand/10"
          aria-label="Jump to pinned message"
        >
          <PinIcon />
          <div className="min-w-0 flex-1">
            <div className="text-[10px] font-semibold uppercase tracking-[0.18em] text-brand">
              Pinned
            </div>
            <div className="truncate text-muted">
              {pinned.deletedAt ? <em>deleted message</em> : pinned.text || (pinned.attachments?.length ? "📎 attachment" : "—")}
            </div>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              togglePin(peer, pinned.id);
            }}
            aria-label="Unpin"
            className="text-faint transition hover:text-ink"
          >
            ×
          </button>
        </button>
      )}

      <div
        ref={listRef}
        className="scroll-surface flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-5"
      >
        {messages.length === 0 ? <EmptyConversation peerName={peerName} /> : null}

        {bubbleGroups.map((group, gi) => (
          <div key={`g-${gi}-${group[0]?.id ?? gi}`} className="flex flex-col gap-1">
            {group.map((msg, idx) => {
              const isMine = msg.from === me.phone;
              const position =
                group.length === 1
                  ? "solo"
                  : idx === 0
                    ? "first"
                    : idx === group.length - 1
                      ? "last"
                      : "middle";
              const dimmed = matchedIds && !matchedIds.has(msg.id);
              return (
                <div
                  key={msg.id}
                  className={dimmed ? "opacity-30 transition" : "transition"}
                >
                  <MessageBubble
                    message={msg}
                    isMine={isMine}
                    position={position}
                    formattedTime={formatChatTime(msg.createdAt)}
                    myPhone={me.phone}
                    isPinned={thread?.pinnedMessageId === msg.id}
                    onReply={handleReplyTrigger}
                    onReact={(messageId, emoji) => toggleReaction(peer, messageId, emoji, me)}
                    onEdit={handleEditTrigger}
                    onDelete={handleDelete}
                    onPin={(messageId) => togglePin(peer, messageId)}
                    onForward={(m) => setForwardingMsg(m)}
                    onOpenImage={(url, name) => setLightbox({ url, name })}
                    onJumpToReplyParent={handleJumpToReplyParent}
                  />
                </div>
              );
            })}
          </div>
        ))}

        <AnimatePresence>{typing && <TypingBubble key="typing" />}</AnimatePresence>
      </div>

      <ComposeBar
        me={me}
        peerName={peerName}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        editing={editing}
        onCancelEdit={() => setEditing(null)}
        onSubmitEdit={(text) => {
          if (editing) {
            editMessage(peer, editing.id, text, me);
            setEditing(null);
          }
        }}
        onSend={(text, attachments) => {
          send(peer, text, me, { replyTo: replyTo ?? undefined, attachments });
          setReplyTo(null);
        }}
        onTypingChange={(isTyping) => emitTyping(peer, isTyping, me)}
      />

      <ImageLightbox
        url={lightbox?.url}
        name={lightbox?.name}
        onClose={() => setLightbox(null)}
      />

      <ForwardPicker
        message={forwardingMsg}
        onCancel={() => setForwardingMsg(null)}
        onChoose={(destPeer) => {
          if (forwardingMsg) {
            forwardMessage(peer, forwardingMsg.id, destPeer, me);
            setForwardingMsg(null);
            if (onSelectPeer && destPeer !== peer) onSelectPeer(destPeer);
          }
        }}
      />
    </section>
  );
}

function formatPresence(
  typing: boolean,
  presence: Presence | undefined,
  peerUserId: string | undefined,
): React.ReactNode {
  if (typing) return <span className="text-brand">typing…</span>;
  if (presence) {
    if (presence.online) return <span className="text-success">online</span>;
    if (presence.lastSeen) return <span>last seen {timeAgo(presence.lastSeen)}</span>;
    return <span>offline</span>;
  }
  return peerUserId ? `@${peerUserId}` : "";
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "just now";
  if (diff < 60 * 60_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 24 * 60 * 60_000) return `${Math.floor(diff / (60 * 60_000))}h ago`;
  const d = new Date(ts);
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function EmptyConversation({ peerName }: { peerName: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.1, type: "spring", stiffness: 320, damping: 28 }}
      className="m-auto flex max-w-[320px] flex-col items-center gap-3 text-center"
    >
      <div className="grid h-14 w-14 place-items-center rounded-full brand-gradient-soft text-brand">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12a8 8 0 0 1-11.6 7.16L4 21l1.84-5.4A8 8 0 1 1 21 12Z" />
        </svg>
      </div>
      <div>
        <p className="text-[15px] font-semibold text-ink">Start your conversation with {peerName}</p>
        <p className="mt-1 text-[12px] leading-relaxed text-muted">
          Hover a bubble to reply, react, edit, forward, pin. Use **bold**, *italic*, `code` in your text. Drag a file to share.
        </p>
      </div>
    </motion.div>
  );
}

/* ───────────── header menu ───────────── */

function HeaderMenu({
  peer,
  peerName,
  muted,
  onToggleMute,
}: {
  peer: Phone;
  peerName: string;
  muted: boolean;
  onToggleMute: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Conversation options"
          className="grid h-9 w-9 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <MoreIcon />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[180px]">
        <DropdownMenuItem onClick={onToggleMute}>
          {muted ? "Unmute conversation" : "Mute conversation"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          onClick={() => {
            const confirmed = window.confirm(
              `Block ${peerName}? They won't be told, and their messages won't reach you.`,
            );
            if (confirmed) void blockPhone(peer);
          }}
          className="text-destructive focus:text-destructive"
        >
          Block {peerName.split(" ")[0]}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/* ───────────── icons ───────────── */
function BackIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M15 18l-6-6 6-6" />
    </svg>
  );
}
function MoreIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="5" r="1" />
      <circle cx="12" cy="12" r="1" />
      <circle cx="12" cy="19" r="1" />
    </svg>
  );
}
function InfoIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}
function SearchIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}
function PinIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 text-brand">
      <line x1="12" y1="17" x2="12" y2="22" />
      <path d="M5 17h14l-2-7H7l-2 7z" />
      <path d="M12 10V3" />
      <path d="M9 3h6" />
    </svg>
  );
}
