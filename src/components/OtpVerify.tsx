import { motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { STATIC_OTP, useAuth } from "../hooks/useAuth.js";
import { formatPhone } from "../lib/utils.js";
import { Button } from "./ui/Button.js";

/**
 * Step 2 — 4-digit OTP entry.
 *
 * Four independent inputs that auto-advance on type and auto-go-back on
 * backspace into an empty cell. Cascade animation on mount so the digits
 * pop in one at a time — pure delight, costs ~80ms.
 *
 * Submits the moment all 4 cells are filled (no manual button press
 * needed). The Verify button is for users who land on the form via
 * autofill or paste.
 */
export function OtpVerify() {
  const pendingPhone = useAuth((s) => s.pendingPhone);
  const verifyOtp = useAuth((s) => s.verifyOtp);
  const signOut = useAuth((s) => s.signOut);

  const [digits, setDigits] = useState<string[]>(["", "", "", ""]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const cellRefs = useRef<Array<HTMLInputElement | null>>([null, null, null, null]);

  const otp = digits.join("");
  const isComplete = otp.length === 4;

  useEffect(() => {
    cellRefs.current[0]?.focus();
  }, []);

  // Auto-submit when all 4 cells are filled. Wrapped in an effect so a
  // paste-fill (which sets all cells in one go) also triggers.
  useEffect(() => {
    if (!isComplete || loading) return;
    void submit(otp);
    // submit is defined inside the component but is stable enough for
    // an effect that only re-runs when ``otp`` changes to complete.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [otp]);

  async function submit(code: string) {
    setError(null);
    setLoading(true);
    const result = await verifyOtp(code);
    if (!result.ok) {
      setError(result.error);
      setLoading(false);
      setDigits(["", "", "", ""]);
      cellRefs.current[0]?.focus();
    }
  }

  function setDigit(idx: number, raw: string) {
    // Accept either a single digit (normal typing) or a 4-digit paste.
    const clean = raw.replace(/\D/g, "");
    if (clean.length === 0) {
      setDigits((d) => {
        const next = [...d];
        next[idx] = "";
        return next;
      });
      return;
    }
    if (clean.length >= 4) {
      // Paste path — fill all four.
      const four = clean.slice(0, 4).split("");
      setDigits([four[0] ?? "", four[1] ?? "", four[2] ?? "", four[3] ?? ""]);
      cellRefs.current[3]?.focus();
      return;
    }
    setDigits((d) => {
      const next = [...d];
      next[idx] = clean[0] ?? "";
      return next;
    });
    if (idx < 3) cellRefs.current[idx + 1]?.focus();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>, idx: number) {
    if (e.key === "Backspace" && !digits[idx] && idx > 0) {
      cellRefs.current[idx - 1]?.focus();
    } else if (e.key === "ArrowLeft" && idx > 0) {
      cellRefs.current[idx - 1]?.focus();
    } else if (e.key === "ArrowRight" && idx < 3) {
      cellRefs.current[idx + 1]?.focus();
    }
  }

  return (
    <motion.div
      initial={{ opacity: 0, x: 16 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -16 }}
      transition={{ type: "spring", stiffness: 320, damping: 30 }}
      className="w-full max-w-[400px]"
    >
      <button
        type="button"
        onClick={signOut}
        className="-ml-2 mb-6 flex items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-muted transition hover:text-ink"
        aria-label="Back to phone entry"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M15 18l-6-6 6-6" />
        </svg>
        Change number
      </button>

      <h1 className="text-[26px] font-bold leading-tight tracking-tight text-ink">
        Enter the code
      </h1>
      <p className="mt-2 text-[14px] leading-relaxed text-muted">
        Sent to{" "}
        <span className="font-semibold text-ink">
          {pendingPhone ? formatPhone(pendingPhone) : "your number"}
        </span>
        .
      </p>

      <div className="mt-8 flex justify-between gap-2 sm:gap-3" role="group" aria-label="OTP digits">
        {digits.map((d, idx) => (
          <motion.input
            key={idx}
            ref={(el) => {
              cellRefs.current[idx] = el;
            }}
            initial={{ opacity: 0, y: 12, scale: 0.92 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{
              type: "spring",
              stiffness: 380,
              damping: 26,
              delay: idx * 0.06,
            }}
            type="text"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={1}
            value={d}
            onChange={(e) => setDigit(idx, e.target.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            onFocus={(e) => e.currentTarget.select()}
            disabled={loading}
            className={`h-16 w-full rounded-2xl border bg-surface text-center text-[28px] font-bold tabular-nums text-ink transition focus:border-brand focus:bg-elevated ${
              d ? "border-brand/60" : "border-line"
            } ${loading ? "opacity-60" : ""}`}
            aria-label={`Digit ${idx + 1}`}
          />
        ))}
      </div>

      {error && (
        <motion.div
          initial={{ opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-[12px] font-medium text-danger"
        >
          {error}
        </motion.div>
      )}

      <div className="mt-6">
        <Button
          className="w-full"
          size="lg"
          loading={loading}
          disabled={!isComplete}
          onClick={() => submit(otp)}
        >
          {loading ? "Verifying…" : "Verify"}
        </Button>
      </div>

      <p className="mt-6 text-center text-[11px] leading-relaxed text-faint">
        Demo mode — the code is{" "}
        <span className="font-mono font-semibold text-muted">{STATIC_OTP}</span>.
      </p>
    </motion.div>
  );
}
