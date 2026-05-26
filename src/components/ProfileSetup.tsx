import { motion } from "framer-motion";
import { useEffect, useMemo, useState } from "react";
import { useAuth } from "../hooks/useAuth.js";
import { searchByUserId } from "../lib/realtime.js";
import { avatarColors, initialsOf } from "../lib/utils.js";
import { Button } from "./ui/Button.js";

/**
 * Step 3 — first-time profile capture.
 *
 * Two fields:
 *  - Display name (free text, 1–32 chars)
 *  - userId (the searchable handle — 3–24 chars, lowercase alphanum +
 *    ``_`` / ``.``). Auto-generated from the display name as a default;
 *    user can edit it. Uniqueness is checked against the server
 *    registry via ``searchByUserId``.
 *
 * Both fields validated inline. Submit gated until both are valid AND
 * the userId check passes.
 */
export function ProfileSetup() {
  const completeProfile = useAuth((s) => s.completeProfile);
  const [name, setName] = useState("");
  const [userId, setUserId] = useState("");
  const [userIdTouched, setUserIdTouched] = useState(false);
  const [checking, setChecking] = useState(false);
  const [available, setAvailable] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Auto-fill userId from display name until the user explicitly edits it.
  useEffect(() => {
    if (userIdTouched) return;
    setUserId(slugifyToUserId(name));
  }, [name, userIdTouched]);

  const userIdValid = useMemo(() => USER_ID_RE.test(userId), [userId]);

  // Debounced availability check against the server registry.
  useEffect(() => {
    if (!userIdValid) {
      setAvailable(null);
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
  }, [userId, userIdValid]);

  const previewSeed = name || userId || "you";
  const { from, to } = avatarColors(previewSeed);

  const canSubmit =
    name.trim().length > 0 && userIdValid && available === true && !submitting;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    // One final check — guard against the window between debounce and
    // submit when someone else might have grabbed the same id.
    const taken = await searchByUserId(userId);
    if (taken) {
      setAvailable(false);
      setSubmitting(false);
      return;
    }
    completeProfile(userId, name);
  }

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ type: "spring", stiffness: 320, damping: 28 }}
      className="w-full max-w-[400px]"
    >
      <div className="mb-7 flex flex-col items-center">
        <motion.div
          key={previewSeed}
          initial={{ scale: 0.85, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ type: "spring", stiffness: 320, damping: 24 }}
          aria-hidden
          className="grid h-24 w-24 place-items-center rounded-full text-[36px] font-bold tracking-tight text-white shadow-lift"
          style={{ background: `linear-gradient(135deg, ${from} 0%, ${to} 100%)` }}
        >
          {initialsOf(name || "?")}
        </motion.div>
      </div>

      <h1 className="text-center text-[26px] font-bold leading-tight tracking-tight text-ink">
        Set up your profile
      </h1>
      <p className="mt-2 text-center text-[14px] leading-relaxed text-muted">
        Pick a name and a handle. Friends find you by handle, not by phone.
      </p>

      <form onSubmit={handleSubmit} className="mt-7 flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-faint">
            Display name
          </span>
          <input
            autoFocus
            type="text"
            maxLength={32}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Riya Sharma"
            className="rounded-2xl border border-line bg-surface px-4 py-3.5 text-[16px] font-medium text-ink placeholder:text-faint focus:border-brand focus:bg-elevated"
          />
        </label>

        <label className="flex flex-col gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-faint">
            Username
          </span>
          <div className="flex items-center gap-2 rounded-2xl border border-line bg-surface px-3 transition focus-within:border-brand focus-within:bg-elevated">
            <span className="text-[16px] font-medium text-faint">@</span>
            <input
              type="text"
              maxLength={24}
              value={userId}
              onChange={(e) => {
                setUserIdTouched(true);
                setUserId(e.target.value.toLowerCase().replace(/[^a-z0-9_.]/g, ""));
              }}
              placeholder="riya.sharma"
              className="flex-1 bg-transparent py-3.5 text-[16px] font-mono font-medium text-ink placeholder:text-faint focus:outline-none"
            />
            <UserIdStatus
              userId={userId}
              valid={userIdValid}
              checking={checking}
              available={available}
            />
          </div>
          <UserIdHelp
            userId={userId}
            valid={userIdValid}
            checking={checking}
            available={available}
          />
        </label>

        <Button type="submit" size="lg" className="w-full" disabled={!canSubmit} loading={submitting}>
          Start chatting
        </Button>
      </form>
    </motion.div>
  );
}

const USER_ID_RE = /^[a-z0-9][a-z0-9_.]{2,23}$/;

function slugifyToUserId(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_.]+/g, ".")
    .replace(/^[._]+/, "")
    .replace(/[._]+$/, "")
    .slice(0, 24);
}

function UserIdStatus({
  userId,
  valid,
  checking,
  available,
}: {
  userId: string;
  valid: boolean;
  checking: boolean;
  available: boolean | null;
}) {
  if (!userId) return null;
  if (!valid) return null;
  if (checking) {
    return (
      <span className="text-[10px] font-semibold uppercase tracking-widest text-faint">
        …
      </span>
    );
  }
  if (available === true) {
    return (
      <span className="text-[10px] font-semibold uppercase tracking-widest text-success">
        free
      </span>
    );
  }
  if (available === false) {
    return (
      <span className="text-[10px] font-semibold uppercase tracking-widest text-danger">
        taken
      </span>
    );
  }
  return null;
}

function UserIdHelp({
  userId,
  valid,
  checking,
  available,
}: {
  userId: string;
  valid: boolean;
  checking: boolean;
  available: boolean | null;
}) {
  if (!userId) {
    return (
      <p className="px-1 text-[11px] text-faint">
        3–24 chars · lowercase letters, digits, <code>.</code> or <code>_</code>
      </p>
    );
  }
  if (!valid) {
    return (
      <p className="px-1 text-[11px] text-danger">
        Must start with a letter or digit. 3–24 chars, lowercase only.
      </p>
    );
  }
  if (checking) {
    return <p className="px-1 text-[11px] text-faint">Checking availability…</p>;
  }
  if (available === false) {
    return (
      <p className="px-1 text-[11px] text-danger">That handle's already taken.</p>
    );
  }
  if (available === true) {
    return (
      <p className="px-1 text-[11px] text-success">
        <span className="font-mono">@{userId}</span> is yours.
      </p>
    );
  }
  return null;
}
