import { AnimatePresence, motion } from "framer-motion";
import { MoreHorizontal, Plus, Search, BellOff } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useAuth } from "../hooks/useAuth.js";
import { useChats } from "../hooks/useChats.js";
import { cn } from "../lib/cn.js";
import { spring, staggerDelay, tween } from "../lib/motion.js";
import { searchByUserId } from "../lib/realtime.js";
import { formatRelativeTime } from "../lib/utils.js";
import type { SenderProfile } from "../types.js";
import { UserAvatar } from "./ui/Avatar.js";
import { Button } from "./ui/Button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";
import { Input } from "./ui/input.js";
import { ScrollArea } from "./ui/scroll-area.js";

interface ChatListProps {
  selectedPeer: string | null;
  onSelectPeer: (peer: string) => void;
  onOpenSettings: () => void;
}

/**
 * Chat list pane — minimal shadcn rebuild.
 *
 *  - "New chat" button at the top reveals an inline @handle search.
 *  - Threads list scrolls in a ScrollArea, each row a low-key card
 *    with avatar + name + relative-time subtitle.
 *  - Active thread gets a subtle accent background + primary indicator.
 */
export function ChatList({ selectedPeer, onSelectPeer, onOpenSettings }: ChatListProps) {
  const me = useAuth((s) => s.me);
  if (!me) return null;
  const threads = useChats((s) => s.threads);
  const presenceByPhone = useChats((s) => s.presenceByPhone);
  const openThread = useChats((s) => s.openThread);

  const [createOpen, setCreateOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [searchState, setSearchState] = useState<SearchState>({ phase: "idle" });

  const orderedThreads = useMemo(() => {
    const list = Object.values(threads);
    list.sort((a, b) => (b.lastMessage?.createdAt ?? 0) - (a.lastMessage?.createdAt ?? 0));
    return list;
  }, [threads]);

  const trimmed = search.trim().toLowerCase();
  const looksLikeHandle = /^[a-z0-9][a-z0-9_.]{2,23}$/.test(trimmed);

  useEffect(() => {
    if (!trimmed) {
      setSearchState({ phase: "idle" });
      return;
    }
    if (!looksLikeHandle || trimmed === me.userId.toLowerCase()) {
      setSearchState({ phase: "missing", query: trimmed });
      return;
    }
    setSearchState({ phase: "looking", query: trimmed });
    const t = setTimeout(async () => {
      const result = await searchByUserId(trimmed);
      if (search.trim().toLowerCase() !== trimmed) return;
      setSearchState(
        result ? { phase: "found", user: result } : { phase: "missing", query: trimmed },
      );
    }, 280);
    return () => clearTimeout(t);
  }, [trimmed, looksLikeHandle, search, me.userId]);

  function handleOpenFound(profile: SenderProfile) {
    openThread(profile.phone, profile);
    onSelectPeer(profile.phone);
    setSearch("");
    setSearchState({ phase: "idle" });
    setCreateOpen(false);
  }

  return (
    <aside className="flex h-full w-full flex-col bg-background md:w-[300px]">
      {/* Header */}
      <div className="flex items-center justify-between gap-2 px-4 pb-3 pt-4">
        <h1 className="text-lg font-semibold tracking-tight text-foreground">
          Chats
        </h1>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setCreateOpen((v) => !v)}
            aria-label="New chat"
            aria-expanded={createOpen}
            className={cn(createOpen && "bg-accent text-accent-foreground")}
          >
            <Plus className="h-4 w-4" />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="More options">
                <MoreHorizontal className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onClick={onOpenSettings}>Settings</DropdownMenuItem>
              <DropdownMenuItem onClick={() => setCreateOpen(true)}>
                New chat
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Inline search panel */}
      <AnimatePresence initial={false}>
        {createOpen && (
          <motion.div
            key="search-panel"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={spring.tight}
            className="overflow-hidden px-4 pb-3"
          >
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                autoFocus
                value={search}
                onChange={(e) =>
                  setSearch(e.target.value.toLowerCase().replace(/[^a-z0-9_.]/g, ""))
                }
                placeholder="Search by @username…"
                className="pl-8 font-mono"
              />
            </div>
            <SearchResultArea
              state={searchState}
              onOpen={handleOpenFound}
              myUserId={me.userId}
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* List */}
      <ScrollArea className="min-h-0 flex-1 px-2">
        {orderedThreads.length === 0 && !createOpen ? (
          <EmptyChatList onCreate={() => setCreateOpen(true)} />
        ) : (
          <ul className="flex flex-col gap-0.5 pb-3">
            <AnimatePresence initial={false}>
              {orderedThreads.map((t, idx) => {
                const isActive = selectedPeer === t.peer;
                return (
                  <motion.li
                    key={t.peer}
                    layout
                    initial={{ opacity: 0, x: -4 }}
                    animate={{
                      opacity: 1,
                      x: 0,
                      transition: { ...spring.soft, delay: staggerDelay(idx) },
                    }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={spring.soft}
                    className="relative"
                  >
                    <button
                      type="button"
                      onClick={() => onSelectPeer(t.peer)}
                      className={cn(
                        "flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors",
                        isActive
                          ? "bg-accent text-accent-foreground"
                          : "hover:bg-accent/50",
                      )}
                    >
                      {isActive && (
                        <motion.span
                          layoutId="thread-indicator"
                          transition={spring.tight}
                          className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-primary"
                          aria-hidden
                        />
                      )}
                      <div className="relative shrink-0">
                        <UserAvatar
                          name={t.peerName ?? t.peerUserId ?? t.peer}
                          seed={t.peerAvatarSeed ?? t.peerUserId ?? t.peer}
                          size={38}
                        />
                        {presenceByPhone[t.peer]?.online && (
                          <span
                            aria-hidden
                            className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-background bg-emerald-500"
                          />
                        )}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5 truncate text-sm font-medium text-foreground">
                            <span className="truncate">
                              {t.peerName ?? (t.peerUserId ? `@${t.peerUserId}` : t.peer)}
                            </span>
                            {t.muted && (
                              <BellOff
                                className="h-3 w-3 shrink-0 text-muted-foreground"
                                aria-label="Muted"
                              />
                            )}
                          </span>
                          {t.lastMessage && (
                            <span className="shrink-0 text-[10px] text-muted-foreground">
                              {formatRelativeTime(t.lastMessage.createdAt)}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2">
                          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                            {t.lastMessage
                              ? `${t.lastMessage.from === me.phone ? "You: " : ""}${
                                  t.lastMessage.deletedAt
                                    ? "deleted message"
                                    : t.lastMessage.text || "📎 attachment"
                                }`
                              : t.peerUserId
                                ? `@${t.peerUserId}`
                                : "Say hi"}
                          </span>
                          {t.unreadCount > 0 && !isActive && (
                            <span
                              className={cn(
                                "grid h-5 min-w-[20px] shrink-0 place-items-center rounded-full px-1.5 text-[10px] font-bold",
                                t.muted
                                  ? "bg-muted text-muted-foreground"
                                  : "bg-primary text-primary-foreground",
                              )}
                            >
                              {t.unreadCount > 9 ? "9+" : t.unreadCount}
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                  </motion.li>
                );
              })}
            </AnimatePresence>
          </ul>
        )}
      </ScrollArea>

      {/* Footer — current user pill */}
      <button
        type="button"
        onClick={onOpenSettings}
        className="flex items-center gap-2.5 border-t px-3 py-3 text-left transition-colors hover:bg-accent/40"
      >
        <UserAvatar name={me.displayName} seed={me.avatarSeed} size={34} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-foreground">
            {me.displayName}
          </div>
          <div className="truncate font-mono text-[10px] text-muted-foreground">
            @{me.userId}
          </div>
        </div>
      </button>
    </aside>
  );
}

/* ───────────── search result area ───────────── */

type SearchState =
  | { phase: "idle" }
  | { phase: "looking"; query: string }
  | { phase: "found"; user: SenderProfile }
  | { phase: "missing"; query: string };

function SearchResultArea({
  state,
  onOpen,
  myUserId,
}: {
  state: SearchState;
  onOpen: (profile: SenderProfile) => void;
  myUserId: string;
}) {
  return (
    <AnimatePresence mode="wait">
      {state.phase === "looking" && (
        <motion.div
          key="looking"
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={tween.fade}
          className="mt-2 flex items-center gap-2 rounded-md bg-muted px-3 py-2"
        >
          <span
            aria-hidden
            className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-muted-foreground/40 border-t-foreground"
          />
          <span className="font-mono text-xs text-muted-foreground">
            Looking up @{state.query}…
          </span>
        </motion.div>
      )}
      {state.phase === "found" && (
        <motion.button
          key="found"
          type="button"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={spring.warm}
          onClick={() => onOpen(state.user)}
          className="mt-2 flex w-full items-center gap-3 rounded-md border bg-card px-3 py-2 text-left transition-colors hover:border-primary/40 hover:bg-accent"
        >
          <UserAvatar
            name={state.user.displayName}
            seed={state.user.avatarSeed}
            size={36}
          />
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-medium text-foreground">
              {state.user.displayName}
            </div>
            <div className="truncate font-mono text-xs text-muted-foreground">
              @{state.user.userId}
            </div>
          </div>
          <span className="shrink-0 text-[10px] font-semibold uppercase tracking-widest text-primary">
            Open →
          </span>
        </motion.button>
      )}
      {state.phase === "missing" && (
        <motion.div
          key="missing"
          initial={{ opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0 }}
          transition={tween.fade}
          className="mt-2 rounded-md bg-muted px-3 py-2.5 text-center"
        >
          <p className="text-xs font-medium text-foreground">
            {state.query === myUserId.toLowerCase()
              ? "That's you."
              : `No user with @${state.query}`}
          </p>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted-foreground">
            Handles are case-insensitive.
          </p>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function EmptyChatList({ onCreate }: { onCreate: () => void }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ ...spring.soft, delay: 0.1 }}
      className="mx-2 mt-6 flex flex-col items-center gap-3 rounded-lg border border-dashed px-4 py-10 text-center"
    >
      <div className="grid h-12 w-12 place-items-center rounded-full bg-muted text-muted-foreground">
        <Search className="h-5 w-5" />
      </div>
      <div>
        <p className="text-sm font-medium text-foreground">No conversations yet</p>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          Find a friend by @handle to start chatting.
        </p>
      </div>
      <Button variant="default" size="sm" onClick={onCreate}>
        <Plus className="h-3.5 w-3.5" /> New chat
      </Button>
    </motion.div>
  );
}
