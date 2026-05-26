import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../hooks/useAuth.js";
import {
  type ActiveSession,
  type BlockedRow,
  fetchActiveSessions,
  fetchBlockedList,
  revokeActiveSession,
  unblockPhone,
} from "../lib/backend-api.js";
import {
  type NotifyConsent,
  readConsent,
  requestNotifyPermission,
  writeConsent,
} from "../lib/notify.js";
import { subscribeForPush, unsubscribeFromPush } from "../lib/push.js";
import { searchByUserId } from "../lib/realtime.js";
import { formatRelativeTime } from "../lib/utils.js";
import { UserAvatar } from "./ui/Avatar.js";
import { Button } from "./ui/Button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { ScrollArea } from "./ui/scroll-area.js";

interface SettingsSheetProps {
  open: boolean;
  onClose: () => void;
}

const STATUS_MAX = 80;
const USER_ID_RE = /^[a-z0-9][a-z0-9_.]{2,23}$/;

/**
 * Settings dialog — shadcn ``Dialog`` shell with sections for profile,
 * status, notifications, active sessions, and blocked users. Each
 * section is its own card-style block for visual scanning.
 */
export function SettingsSheet({ open, onClose }: SettingsSheetProps) {
  const me = useAuth((s) => s.me);
  const updateProfile = useAuth((s) => s.updateProfile);
  const updateStatus = useAuth((s) => s.updateStatus);

  const [name, setName] = useState(me?.displayName ?? "");
  const [userId, setUserId] = useState(me?.userId ?? "");
  const [statusDraft, setStatusDraft] = useState(me?.status ?? "");
  const [statusSaving, setStatusSaving] = useState(false);
  const [statusSavedAt, setStatusSavedAt] = useState(0);
  const [checking, setChecking] = useState(false);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(0);
  const [consent, setConsent] = useState<NotifyConsent>(readConsent());

  const [sessions, setSessions] = useState<ActiveSession[]>([]);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [blocks, setBlocks] = useState<BlockedRow[]>([]);
  const [blocksLoaded, setBlocksLoaded] = useState(false);

  useEffect(() => {
    if (open && me) {
      setName(me.displayName);
      setUserId(me.userId);
      setStatusDraft(me.status ?? "");
      setStatusSavedAt(0);
      setAvailable(null);
      setSavedAt(0);
      setConsent(readConsent());
      setSessionsLoaded(false);
      setBlocksLoaded(false);
    }
  }, [open, me]);

  const loadSessions = useCallback(async () => {
    const rows = await fetchActiveSessions();
    setSessions(rows);
    setSessionsLoaded(true);
  }, []);
  const loadBlocks = useCallback(async () => {
    const rows = await fetchBlockedList();
    setBlocks(rows);
    setBlocksLoaded(true);
  }, []);
  useEffect(() => {
    if (!open) return;
    if (!sessionsLoaded) void loadSessions();
    if (!blocksLoaded) void loadBlocks();
  }, [open, sessionsLoaded, blocksLoaded, loadSessions, loadBlocks]);

  useEffect(() => {
    if (!me) return;
    if (userId === me.userId) {
      setAvailable(true);
      setChecking(false);
      return;
    }
    if (!USER_ID_RE.test(userId)) {
      setAvailable(null);
      setChecking(false);
      return;
    }
    setChecking(true);
    setAvailable(null);
    const t = setTimeout(async () => {
      const result = await searchByUserId(userId);
      setAvailable(result === null);
      setChecking(false);
    }, 350);
    return () => clearTimeout(t);
  }, [userId, me]);

  if (!me) return null;

  const nameChanged = name.trim() !== me.displayName;
  const idChanged = userId !== me.userId;
  const dirty = nameChanged || idChanged;
  const userIdOk = userId === me.userId || (USER_ID_RE.test(userId) && available === true);
  const canSave = dirty && userIdOk && name.trim().length > 0 && !saving;

  async function handleSave() {
    if (!canSave) return;
    setSaving(true);
    try {
      if (idChanged) {
        const taken = await searchByUserId(userId);
        if (taken) {
          setAvailable(false);
          setSaving(false);
          return;
        }
      }
      updateProfile({ displayName: name.trim(), userId });
      setSavedAt(Date.now());
    } finally {
      setSaving(false);
    }
  }

  async function handleEnableNotifications() {
    const next = await requestNotifyPermission();
    setConsent(next);
    if (next === "granted") void subscribeForPush();
  }

  function handleDisableNotifications() {
    writeConsent("off");
    setConsent("off");
    void unsubscribeFromPush();
  }

  async function handleSaveStatus() {
    if (!me) return;
    setStatusSaving(true);
    try {
      const stored = await updateStatus(statusDraft);
      if (stored !== null || statusDraft.trim() === "") {
        setStatusDraft(stored ?? "");
        setStatusSavedAt(Date.now());
      }
    } finally {
      setStatusSaving(false);
    }
  }

  async function handleRevokeSession(refreshHash: string) {
    const ok = await revokeActiveSession(refreshHash);
    if (ok) {
      setSessions((prev) => prev.filter((s) => s.refreshHash !== refreshHash));
    }
  }

  async function handleUnblock(phone: string) {
    const ok = await unblockPhone(phone);
    if (ok) {
      setBlocks((prev) => prev.filter((b) => b.blocked !== phone));
    }
  }

  const statusDirty = (me.status ?? "") !== statusDraft;
  const canSaveStatus = statusDirty && !statusSaving && statusDraft.length <= STATUS_MAX;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent className="max-w-md gap-0 p-0">
        <DialogHeader className="border-b px-6 py-4">
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription className="sr-only">
            Manage your profile, status, notifications, sessions, and blocked users.
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[70vh]">
          <div className="space-y-6 px-6 py-5">
            {/* Profile */}
            <section className="flex items-center gap-4">
              <UserAvatar name={name || me.displayName} seed={me.avatarSeed} size={56} />
              <div className="min-w-0 flex-1">
                <div className="truncate text-base font-semibold text-foreground">
                  {name || "—"}
                </div>
                <div className="truncate font-mono text-xs text-muted-foreground">
                  @{userId || ""}
                </div>
              </div>
            </section>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSave();
              }}
              className="space-y-3"
            >
              <Field label="Display name">
                <Input
                  value={name}
                  maxLength={32}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
              <Field
                label="Username"
                hint={
                  userId === me.userId
                    ? undefined
                    : !USER_ID_RE.test(userId)
                      ? "Letters, numbers, _ and . — min 3 chars"
                      : checking
                        ? "Checking…"
                        : available === true
                          ? "Available"
                          : available === false
                            ? "Taken"
                            : undefined
                }
                hintTone={
                  userId === me.userId
                    ? "muted"
                    : available === true
                      ? "success"
                      : available === false || (!checking && !USER_ID_RE.test(userId))
                        ? "destructive"
                        : "muted"
                }
              >
                <div className="relative">
                  <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-sm text-muted-foreground">
                    @
                  </span>
                  <Input
                    value={userId}
                    maxLength={24}
                    onChange={(e) =>
                      setUserId(
                        e.target.value.toLowerCase().replace(/[^a-z0-9_.]/g, ""),
                      )
                    }
                    className="pl-7 font-mono"
                  />
                </div>
              </Field>
              <Button
                type="submit"
                className="w-full"
                disabled={!canSave}
                loading={saving}
              >
                {savedAt && !dirty ? "Saved" : "Save changes"}
              </Button>
            </form>

            {/* Status */}
            <SectionHeader>Status</SectionHeader>
            <div className="space-y-2">
              <p className="text-xs leading-relaxed text-muted-foreground">
                A short line peers see next to your name. Max {STATUS_MAX} characters.
              </p>
              <div className="flex gap-2">
                <Input
                  value={statusDraft}
                  maxLength={STATUS_MAX}
                  onChange={(e) => setStatusDraft(e.target.value.slice(0, STATUS_MAX))}
                  placeholder="What's up?"
                />
                <Button
                  size="default"
                  onClick={() => void handleSaveStatus()}
                  disabled={!canSaveStatus}
                  loading={statusSaving}
                >
                  {statusSavedAt && !statusDirty ? "Saved" : "Save"}
                </Button>
              </div>
            </div>

            {/* Notifications */}
            <SectionHeader>Notifications</SectionHeader>
            <div className="flex items-start justify-between gap-3 rounded-md border p-3">
              <p className="flex-1 text-xs leading-relaxed text-muted-foreground">
                {consent === "granted"
                  ? "Desktop alerts and sound are on."
                  : consent === "denied"
                    ? "Browser blocked notifications. Re-enable from the lock icon."
                    : consent === "off"
                      ? "Turned off. Re-enable anytime."
                      : "Get a system alert when a message arrives in another tab."}
              </p>
              {consent === "granted" ? (
                <Button variant="outline" size="sm" onClick={handleDisableNotifications}>
                  Turn off
                </Button>
              ) : (
                <Button
                  size="sm"
                  disabled={consent === "denied"}
                  onClick={() => void handleEnableNotifications()}
                >
                  Enable
                </Button>
              )}
            </div>

            {/* Sessions */}
            <div className="flex items-center justify-between">
              <SectionHeader>Active sessions</SectionHeader>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void loadSessions()}
                className="text-[10px] uppercase tracking-widest"
              >
                Refresh
              </Button>
            </div>
            <ul className="space-y-1.5">
              {!sessionsLoaded && <li className="text-xs text-muted-foreground">Loading…</li>}
              {sessionsLoaded && sessions.length === 0 && (
                <li className="text-xs text-muted-foreground">No active sessions.</li>
              )}
              {sessions.map((s) => (
                <li
                  key={s.refreshHash}
                  className="flex items-center gap-2 rounded-md border p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-xs font-medium text-foreground">
                      {s.deviceLabel ?? "Unknown device"}
                    </div>
                    <div className="truncate text-[10px] text-muted-foreground">
                      Last used {formatRelativeTime(s.lastUsedAt ?? s.createdAt)}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleRevokeSession(s.refreshHash)}
                  >
                    Revoke
                  </Button>
                </li>
              ))}
            </ul>

            {/* Blocked */}
            <div className="flex items-center justify-between">
              <SectionHeader>Blocked</SectionHeader>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void loadBlocks()}
                className="text-[10px] uppercase tracking-widest"
              >
                Refresh
              </Button>
            </div>
            <ul className="space-y-1.5">
              {!blocksLoaded && <li className="text-xs text-muted-foreground">Loading…</li>}
              {blocksLoaded && blocks.length === 0 && (
                <li className="text-xs text-muted-foreground">No one blocked.</li>
              )}
              {blocks.map((b) => (
                <li
                  key={b.blocked}
                  className="flex items-center gap-2 rounded-md border p-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-mono text-xs text-foreground">{b.blocked}</div>
                    <div className="text-[10px] text-muted-foreground">
                      Blocked {formatRelativeTime(b.createdAt)}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void handleUnblock(b.blocked)}
                  >
                    Unblock
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>
  );
}

function SectionHeader({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="text-[10px] font-semibold uppercase tracking-widest text-muted-foreground">
      {children}
    </h3>
  );
}

function Field({
  label,
  hint,
  hintTone = "muted",
  children,
}: {
  label: string;
  hint?: string;
  hintTone?: "muted" | "success" | "destructive";
  children: React.ReactNode;
}) {
  const hintColor =
    hintTone === "success"
      ? "text-emerald-600 dark:text-emerald-400"
      : hintTone === "destructive"
        ? "text-destructive"
        : "text-muted-foreground";
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-foreground">{label}</span>
      {children}
      {hint && <span className={`block text-[10px] ${hintColor}`}>{hint}</span>}
    </label>
  );
}
