/**
 * Browser-notification helper.
 *
 * Fires a system notification when a new message arrives AND the user
 * isn't currently looking at the thread (or the tab itself is hidden).
 * Notifications are opt-in — we never auto-request permission on first
 * load; the user clicks an explicit affordance in the chat-list header,
 * we ask via ``Notification.requestPermission``, and remember the
 * result in ``chitchat.notifyConsent.v1``.
 *
 * Sound: an OscillatorNode beep (no asset to ship). Toggled by the same
 * consent state.
 */

const CONSENT_KEY = "chitchat.notifyConsent.v1";

export type NotifyConsent = "pending" | "granted" | "denied" | "off";

export function readConsent(): NotifyConsent {
  if (typeof window === "undefined") return "pending";
  try {
    const raw = window.localStorage.getItem(CONSENT_KEY);
    if (raw === "granted" || raw === "denied" || raw === "off") return raw;
    return "pending";
  } catch {
    return "pending";
  }
}

export function writeConsent(c: NotifyConsent): void {
  try {
    window.localStorage.setItem(CONSENT_KEY, c);
  } catch {
    // ignore
  }
}

/** Prompt the user for permission. Returns the new consent value. */
export async function requestNotifyPermission(): Promise<NotifyConsent> {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "denied";
  }
  if (Notification.permission === "granted") {
    writeConsent("granted");
    return "granted";
  }
  if (Notification.permission === "denied") {
    writeConsent("denied");
    return "denied";
  }
  const result = await Notification.requestPermission();
  const next: NotifyConsent = result === "granted" ? "granted" : "denied";
  writeConsent(next);
  return next;
}

/** Fire a desktop notification. Caller is responsible for the "should I
 *  even fire this" decision (tab visibility, thread focused, mute, etc.) —
 *  this function just sends the OS-level toast. */
export function fireDesktopNotification(opts: {
  title: string;
  body: string;
  iconSeed?: string;
}): void {
  if (typeof window === "undefined") return;
  if (typeof Notification === "undefined") return;
  if (Notification.permission !== "granted") return;
  if (readConsent() !== "granted") return;
  try {
    const n = new Notification(opts.title, {
      body: opts.body,
      // Use the same brand SVG as the favicon so the toast feels on-brand
      // without a separate asset round-trip.
      icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0%25' y1='0%25' x2='100%25' y2='100%25'%3E%3Cstop offset='0%25' stop-color='%237c5cff'/%3E%3Cstop offset='100%25' stop-color='%23ff5cff'/%3E%3C/linearGradient%3E%3C/defs%3E%3Cpath d='M16 4c-7.2 0-13 5.4-13 12 0 3.2 1.4 6.1 3.6 8.3-.5 2.2-1.8 4.1-2.4 5 4.4-.6 7-2.4 8.3-3.4 1.1.3 2.3.4 3.5.4 7.2 0 13-5.4 13-12S23.2 4 16 4z' fill='url(%23g)'/%3E%3C/svg%3E",
      tag: "chitchat",
      // Renotify so the user gets a flash even if they're focused on
      // the OS (some browsers de-dupe by tag otherwise).
      renotify: true,
    } as NotificationOptions);
    // Auto-close after 6s so the user's notification tray doesn't fill
    // up if they walk away.
    setTimeout(() => n.close(), 6000);
    n.onclick = () => {
      window.focus();
      n.close();
    };
  } catch {
    // Notification constructor throws on some Safari iOS versions even
    // with granted permission; swallow.
  }
}

/** Brief sine-wave beep via WebAudio. Avoids shipping an audio file. */
let audioCtx: AudioContext | null = null;
export function chime(): void {
  if (typeof window === "undefined") return;
  if (readConsent() !== "granted") return;
  // Lazily construct the audio context — Chrome blocks construction
  // before a user gesture has occurred, so a fresh page-load chime
  // would log a warning. The first message after consent ALWAYS comes
  // after a click (the consent click), so this is safe.
  try {
    if (!audioCtx) {
      const Ctor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!Ctor) return;
      audioCtx = new Ctor();
    }
    if (audioCtx.state === "suspended") {
      void audioCtx.resume();
    }
    const t0 = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.connect(gain).connect(audioCtx.destination);
    // Two-note chirp (E5 → A5). Quiet — peak 0.04 amplitude.
    osc.type = "sine";
    osc.frequency.setValueAtTime(659.25, t0);
    osc.frequency.linearRampToValueAtTime(880, t0 + 0.12);
    gain.gain.setValueAtTime(0, t0);
    gain.gain.linearRampToValueAtTime(0.04, t0 + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.32);
    osc.start(t0);
    osc.stop(t0 + 0.34);
  } catch {
    // ignore
  }
}
