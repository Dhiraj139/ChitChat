import { motion } from "framer-motion";
import { useRef, useState } from "react";
import { useAuth } from "../hooks/useAuth.js";
import { Button } from "./ui/Button.js";

/**
 * Step 1 of the auth flow — enter phone number, request OTP.
 *
 * Animated entry from the left so the back-arrow on the OTP screen feels
 * like a reverse navigation. The phone input is autofocus + inputMode=tel
 * so mobile keyboards open in numeric layout.
 */
export function PhoneLogin() {
  const requestOtp = useAuth((s) => s.requestOtp);
  const [value, setValue] = useState("+91 ");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    const result = await requestOtp(value);
    if (!result.ok) {
      setError(result.error);
      setLoading(false);
      inputRef.current?.focus();
    }
    // On success the parent re-renders into <OtpVerify />.
  }

  return (
    <motion.div
      initial={{ opacity: 0, x: -16 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: 16 }}
      transition={{ type: "spring", stiffness: 320, damping: 30 }}
      className="w-full max-w-[400px]"
    >
      <BrandHeader />
      <h1 className="text-[26px] font-bold leading-tight tracking-tight text-ink">
        What's your number?
      </h1>
      <p className="mt-2 text-[14px] leading-relaxed text-muted">
        We'll send a 4-digit code to verify it. In demo mode any code works.
      </p>

      <form onSubmit={handleSubmit} className="mt-7 flex flex-col gap-4">
        <label className="flex flex-col gap-1.5">
          <span className="text-[11px] font-semibold uppercase tracking-[0.16em] text-faint">
            Phone number
          </span>
          <input
            ref={inputRef}
            type="tel"
            inputMode="tel"
            autoFocus
            autoComplete="tel"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="+91 9876543210"
            className="rounded-2xl border border-line bg-surface px-4 py-3.5 text-[16px] font-medium text-ink placeholder:text-faint focus:border-brand focus:bg-elevated"
          />
        </label>

        {error && (
          <motion.div
            initial={{ opacity: 0, y: -4 }}
            animate={{ opacity: 1, y: 0 }}
            className="rounded-lg bg-danger/10 px-3 py-2 text-[12px] font-medium text-danger"
          >
            {error}
          </motion.div>
        )}

        <Button
          type="submit"
          size="lg"
          loading={loading}
          className="w-full"
        >
          {loading ? "Sending code…" : "Continue"}
        </Button>
      </form>

      <p className="mt-6 text-center text-[11px] leading-relaxed text-faint">
        By continuing you agree to be a good citizen.
        <br />
        This is a portfolio demo — no SMS is actually sent.
      </p>
    </motion.div>
  );
}

function BrandHeader() {
  return (
    <div className="mb-8 flex items-center gap-3">
      <div
        aria-hidden
        className="grid h-12 w-12 place-items-center rounded-2xl brand-gradient shadow-bubble"
      >
        <svg width="22" height="22" viewBox="0 0 32 32" fill="none">
          <path
            d="M16 4c-7.2 0-13 5.4-13 12 0 3.2 1.4 6.1 3.6 8.3-.5 2.2-1.8 4.1-2.4 5 4.4-.6 7-2.4 8.3-3.4 1.1.3 2.3.4 3.5.4 7.2 0 13-5.4 13-12S23.2 4 16 4z"
            fill="white"
          />
        </svg>
      </div>
      <div>
        <div className="text-[20px] font-extrabold leading-none tracking-tight text-ink">
          ChitChat
        </div>
        <div className="mt-1 text-[10px] font-semibold uppercase tracking-[0.22em] text-muted">
          fast · real-time · private
        </div>
      </div>
    </div>
  );
}
