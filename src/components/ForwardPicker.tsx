import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useState } from "react";
import { useChats } from "../hooks/useChats.js";
import { searchByUserId } from "../lib/realtime.js";
import type { Message, Phone, SenderProfile } from "../types.js";
import { UserAvatar } from "./ui/Avatar.js";

interface ForwardPickerProps {
  message: Message | null;
  onCancel: () => void;
  onChoose: (peer: Phone) => void;
}

/**
 * Modal picker for forwarding a message. Shows your existing threads
 * to pick from, plus a "find new" search by `@userId` that hits the
 * server registry so you can forward to someone you've never chatted
 * with before.
 */
export function ForwardPicker({ message, onCancel, onChoose }: ForwardPickerProps) {
  const threads = useChats((s) => s.threads);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchHit, setSearchHit] = useState<SenderProfile | null>(null);
  const [searching, setSearching] = useState(false);

  const orderedThreads = Object.values(threads).sort(
    (a, b) => (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0),
  );

  useEffect(() => {
    if (!message) {
      setSearchQuery("");
      setSearchHit(null);
      setSearching(false);
    }
  }, [message]);

  useEffect(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !/^[a-z0-9][a-z0-9_.]{2,23}$/.test(q)) {
      setSearchHit(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    const t = setTimeout(async () => {
      const r = await searchByUserId(q);
      if (searchQuery.trim().toLowerCase() !== q) return; // stale
      setSearchHit(r);
      setSearching(false);
    }, 280);
    return () => clearTimeout(t);
  }, [searchQuery]);

  if (!message) return null;

  return (
    <AnimatePresence>
      <motion.div
        key="fwd-backdrop"
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.16 }}
        className="fixed inset-0 z-[85] flex items-center justify-center bg-canvas/70 backdrop-blur-sm"
        onClick={onCancel}
      >
        <motion.div
          key="fwd-panel"
          initial={{ opacity: 0, y: 12, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, y: 8, scale: 0.98 }}
          transition={{ type: "spring", stiffness: 360, damping: 30 }}
          onClick={(e) => e.stopPropagation()}
          className="relative w-full max-w-[440px] overflow-hidden rounded-2xl border border-line bg-surface shadow-lift"
        >
          <header className="flex items-center justify-between border-b border-line px-5 py-4">
            <h2 className="text-[15px] font-bold tracking-tight text-ink">Forward to…</h2>
            <button
              type="button"
              onClick={onCancel}
              aria-label="Cancel forward"
              className="grid h-8 w-8 place-items-center rounded-full text-muted hover:bg-elevated hover:text-ink"
            >
              ×
            </button>
          </header>

          {/* Preview of what's being forwarded — gives confidence + a chance
              to cancel if the user clicked the wrong bubble. */}
          <div className="border-b border-line px-5 py-3 text-[12px] text-muted">
            <span className="font-semibold text-faint">Forwarding:</span>{" "}
            {message.deletedAt ? (
              <em>(deleted)</em>
            ) : (
              message.text || (message.attachments?.length ? "📎 attachment" : "—")
            )}
          </div>

          <div className="px-5 py-3">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) =>
                setSearchQuery(e.target.value.toLowerCase().replace(/[^a-z0-9_.]/g, ""))
              }
              placeholder="Search @username…"
              className="w-full rounded-full border border-line bg-elevated px-3 py-2 font-mono text-[12px] text-ink placeholder:text-faint focus:border-brand focus:bg-canvas"
            />
            {searching && (
              <p className="mt-1.5 text-[11px] text-faint">Looking up @{searchQuery}…</p>
            )}
            {!searching && searchQuery && !searchHit && (
              <p className="mt-1.5 text-[11px] text-muted">No user with @{searchQuery}</p>
            )}
            {!searching && searchHit && (
              <button
                type="button"
                onClick={() => onChoose(searchHit.phone)}
                className="mt-2 flex w-full items-center gap-3 rounded-xl border border-brand/30 bg-brand/10 px-3 py-2 text-left transition hover:bg-brand/15"
              >
                <UserAvatar name={searchHit.displayName} seed={searchHit.avatarSeed} size={36} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-ink">
                    {searchHit.displayName}
                  </div>
                  <div className="truncate font-mono text-[11px] text-muted">
                    @{searchHit.userId}
                  </div>
                </div>
                <span className="text-[10px] font-semibold uppercase tracking-widest text-brand">
                  Forward →
                </span>
              </button>
            )}
          </div>

          <div className="max-h-[360px] overflow-y-auto">
            {orderedThreads.length === 0 ? (
              <p className="px-5 py-6 text-center text-[12px] text-muted">
                No existing chats. Search for a username above.
              </p>
            ) : (
              <ul className="flex flex-col">
                <li className="px-5 pt-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-faint">
                  Recent chats
                </li>
                {orderedThreads.map((t) => (
                  <li key={t.peer}>
                    <button
                      type="button"
                      onClick={() => onChoose(t.peer)}
                      className="flex w-full items-center gap-3 px-5 py-2.5 text-left transition hover:bg-elevated"
                    >
                      <UserAvatar
                        name={t.peerName ?? t.peerUserId ?? t.peer}
                        seed={t.peerAvatarSeed ?? t.peerUserId ?? t.peer}
                        size={36}
                      />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-semibold text-ink">
                          {t.peerName ?? (t.peerUserId ? `@${t.peerUserId}` : t.peer)}
                        </div>
                        {t.peerUserId && (
                          <div className="truncate font-mono text-[11px] text-muted">
                            @{t.peerUserId}
                          </div>
                        )}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </motion.div>
      </motion.div>
    </AnimatePresence>
  );
}
