/**
 * Pure utility helpers — no React, no state. Safe to import anywhere.
 */

/** Normalize a phone string to digits only. We accept ``+91 98765 43210``
 *  / ``+91-98765-43210`` / ``9876543210`` and emit a canonical form. The
 *  leading ``+`` is preserved if present because country code semantics
 *  matter; otherwise everything else is stripped. */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const plus = trimmed.startsWith("+") ? "+" : "";
  const digits = trimmed.replace(/\D/g, "");
  return plus + digits;
}

/** Display the phone with a single space after the country code (for
 *  +-prefixed numbers) or in groups of 3-3-4 for plain digits. Pure
 *  cosmetic — never persist this form. */
export function formatPhone(phone: string): string {
  if (phone.startsWith("+")) {
    // Naive: country code is the first 1-3 digits after +. Use 2 by
    // default; that covers India (+91), UK (+44), US (+1 → falls back).
    const digits = phone.slice(1);
    if (digits.length <= 4) return phone;
    return `+${digits.slice(0, 2)} ${digits.slice(2)}`;
  }
  // Plain digits — group 3-3-4 (US-ish).
  if (phone.length === 10) {
    return `${phone.slice(0, 3)} ${phone.slice(3, 6)} ${phone.slice(6)}`;
  }
  return phone;
}

/** Derive a deterministic two-color gradient from a string. Used for
 *  avatar tints — same input always yields the same colors, no extra
 *  storage. */
export function avatarColors(seed: string): { from: string; to: string } {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  const h1 = Math.abs(hash) % 360;
  const h2 = (h1 + 60) % 360;
  return {
    from: `hsl(${h1}, 75%, 58%)`,
    to: `hsl(${h2}, 78%, 64%)`,
  };
}

/** Initials from a display name — first letters of up to two words. */
export function initialsOf(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2);
  if (parts.length === 0) return "?";
  return parts
    .map((p) => p[0]?.toUpperCase() ?? "")
    .join("");
}

/** Format a timestamp for the chat header / last-message preview.
 *  - Today → "9:42 AM"
 *  - Yesterday → "Yesterday"
 *  - Same week → "Tuesday"
 *  - Older → "Apr 5"
 */
/** Compact "x time ago" formatter used by Settings sessions / blocks
 *  lists. Always backward-looking; an ``undefined`` / future timestamp
 *  returns ``"just now"``. */
export function formatRelativeTime(ts: number | null | undefined): string {
  if (typeof ts !== "number" || !Number.isFinite(ts)) return "just now";
  const now = Date.now();
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return "just now";
  if (diff < 60 * 60_000) {
    const m = Math.floor(diff / 60_000);
    return `${m} min${m === 1 ? "" : "s"} ago`;
  }
  if (diff < 24 * 60 * 60_000) {
    const h = Math.floor(diff / (60 * 60_000));
    return `${h} hour${h === 1 ? "" : "s"} ago`;
  }
  if (diff < 7 * 24 * 60 * 60_000) {
    const d = Math.floor(diff / (24 * 60 * 60_000));
    return `${d} day${d === 1 ? "" : "s"} ago`;
  }
  const date = new Date(ts);
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: "numeric" });
}

export function formatChatTime(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const dayMs = 24 * 60 * 60 * 1000;
  const diff = now.getTime() - d.getTime();
  if (diff < 2 * dayMs) return "Yesterday";
  if (diff < 7 * dayMs) {
    return d.toLocaleDateString([], { weekday: "long" });
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

/** Group consecutive messages by sender + within a 5-minute window so the
 *  bubble cluster reads as one breath. Returns an array of arrays — each
 *  inner array is a contiguous run. */
export function groupBubbles<T extends { from: string; createdAt: number }>(
  messages: T[],
): T[][] {
  const groups: T[][] = [];
  const FIVE_MIN = 5 * 60 * 1000;
  for (const m of messages) {
    const last = groups[groups.length - 1];
    const lastMsg = last?.[last.length - 1];
    if (
      last &&
      lastMsg &&
      lastMsg.from === m.from &&
      m.createdAt - lastMsg.createdAt < FIVE_MIN
    ) {
      last.push(m);
    } else {
      groups.push([m]);
    }
  }
  return groups;
}
