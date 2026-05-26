/* ChitChat service worker — Phase 5 web push.
 *
 * Two events:
 *   ``push``              — fires when the push service pings the browser.
 *                            Phase 5 sends empty payloads so we just show a
 *                            generic "New message" toast. Future: decrypt
 *                            JSON payload and use sender / preview text.
 *
 *   ``notificationclick`` — focus an existing ChitChat tab (or open one)
 *                            when the user taps the notification.
 *
 * The SW also no-ops the install + activate lifecycle so updates roll
 * out without a full uninstall. ``skipWaiting`` and ``clients.claim``
 * make a fresh deploy take effect on the next page load instead of
 * waiting for all tabs to close.
 */

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  event.waitUntil(handlePush(event));
});

async function handlePush(event) {
  // If any ChitChat tab is currently focused, the in-page chime + the
  // in-page Notification API (see ``src/lib/notify.ts``) already handle
  // user-feedback. Suppress the OS-level toast to avoid double-buzz.
  try {
    const all = await self.clients.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
    const anyFocused = all.some((c) => c.focused);
    if (anyFocused) return;
  } catch {
    // matchAll failed for some odd reason — fall through and show the
    // notification anyway; better to over-notify than to ghost the
    // user.
  }

  // Try to read the payload as JSON. Phase 5 sends empty pushes, but
  // baking in a parser keeps the future encrypted-payload upgrade a
  // one-line server change.
  let title = "New message";
  let body = "Open ChitChat to see your message.";
  try {
    const text = event.data?.text();
    if (text) {
      const parsed = JSON.parse(text);
      if (typeof parsed.title === "string") title = parsed.title;
      if (typeof parsed.body === "string") body = parsed.body;
    }
  } catch {
    // Empty payload or non-JSON — keep the generic copy.
  }

  await self.registration.showNotification(title, {
    body,
    icon:
      "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0%25' y1='0%25' x2='100%25' y2='100%25'%3E%3Cstop offset='0%25' stop-color='%237c5cff'/%3E%3Cstop offset='100%25' stop-color='%23ff5cff'/%3E%3C/linearGradient%3E%3C/defs%3E%3Cpath d='M16 4c-7.2 0-13 5.4-13 12 0 3.2 1.4 6.1 3.6 8.3-.5 2.2-1.8 4.1-2.4 5 4.4-.6 7-2.4 8.3-3.4 1.1.3 2.3.4 3.5.4 7.2 0 13-5.4 13-12S23.2 4 16 4z' fill='url(%23g)'/%3E%3C/svg%3E",
    tag: "chitchat-push",
    renotify: true,
    // Critical: the foreground tab can pre-empt this with its own
    // in-page Notification (same ``tag``), so don't keep stale toasts.
    silent: false,
  });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(focusOrOpen());
});

async function focusOrOpen() {
  // Prefer to refocus an existing ChitChat tab over opening a new one
  // so the user doesn't end up with three duplicates after a couple of
  // pushes.
  const all = await self.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const c of all) {
    if (c.url.startsWith(self.registration.scope) && "focus" in c) {
      return c.focus();
    }
  }
  if (self.clients.openWindow) {
    return self.clients.openWindow("/");
  }
  return undefined;
}
