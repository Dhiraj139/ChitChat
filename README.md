# ChitChat

A small, beautiful 1:1 messaging app. Sign in with a phone number, verify with a 4-digit OTP, talk to anyone on the network. Real-time, persistent, dark-by-default.

## What it is

ChitChat is a portfolio-shaped messaging client. It deliberately scopes to **1:1 text chats** so it can polish every interaction: the OTP cascade, the gradient bubbles, the typing indicator stagger, the auto-scroll behaviour. No groups, no media, no voice calls.

## Try it

```bash
npm install
npm run dev
```

Then open **two tabs** at the same `localhost:5180` URL. Sign in with two different phone numbers (e.g. `+91 9999911111` in tab A, `+91 9999922222` in tab B). In each tab, type the **other** number into the chat list search and hit Enter. Send messages — they appear live in the other tab.

The OTP is mocked: **any 4-digit code works** (`1234` is the suggested default). No SMS is actually sent.

## Optional: real backend via Cloudflare D1 (Phase 1 — user registry)

The PartyKit Worker now supports a Cloudflare D1 binding for the persistent user registry. Without it, the app falls back to in-memory Durable Object storage (current behaviour). With it, `@username` search works across DO restarts and survives forever.

### One-time setup (you do this on your machine)

```bash
# 1. Install + log into Cloudflare
npm install
npx wrangler login

# 2. Create the D1 database
npx wrangler d1 create chitchat-db
# → copies a ``database_id`` to stdout. Paste it into BOTH:
#     - partykit.json  (d1_databases[].database_id)
#     - wrangler.toml  (d1_databases[].database_id)

# 3. Apply the schema locally + remotely
npm run db:migrate:local   # local SQLite under .wrangler/state/
npm run db:migrate:remote  # production D1

# 4. Run as usual — the Worker now reads/writes from D1 on register/search
npm run dev
```

### What the binding gives you

- **Persistent user registry.** Sign up on Browser A → close it → sign up on Browser B with a different number → Browser B can find Browser A's `@username` even though Browser A is offline and the Durable Object was recycled.
- **Last-seen survives DO restarts.** A user who hasn't connected in days still shows the right "last seen 3 days ago" stamp.
- **Backward-compatible.** If the binding is missing or the database is unreachable, the server logs an error and continues using DO storage. The app keeps working.

### Phase 2 — message persistence ✅

Once D1 is bound (see Phase 1 setup), the Worker also persists every chat message, edit, delete, reaction, and read-receipt to D1. New behaviours:

- **Sign in from a fresh device → see full chat history.** The Worker exposes `GET /api/messages/recent?phone=<phone>` which the client calls on init. Recent messages backfill into the local store, deduped by id against whatever's in localStorage.
- **Offline inbox is durable.** Previously capped at 200 in DO storage; now uncapped in D1. A peer who's been offline for weeks gets every message they missed on next connect.
- **Pagination endpoint** `GET /api/messages/between?phone=<phone>&peer=<peer>&before=<ts>&limit=50` is available for older-history scroll-back (UI for this lands in a future phase).

**Security note:** Phase 2 trusts the `phone` query param as identity — same model as the WebSocket connect. **Phase 3 replaces both with signed JWT** issued via Firebase Phone Auth + our own token. Don't expose this to the public internet until Phase 3 lands.

### Phase 3 — real auth via JWT ✅

The Worker now issues + verifies signed JWTs. Refresh tokens live in the `sessions` table (SHA-256 hashed; raw tokens never persist server-side). Once D1 is bound and the deploy includes Phase 3:

- **WebSocket connects with `?token=<jwt>`**, server validates the signature; legacy `?phone=` fallback still accepted during the migration window.
- **HTTP requests send `Authorization: Bearer <jwt>`**, auto-refresh on 401.
- **Static OTP `8520` still works** — the swap to real Firebase Phone Auth / Twilio Verify is a 50-LOC change in `party/server.ts` `handleVerifyOtp`. Plumbing (JWT issuance, refresh, revocation) is all in place.

### Production: set a real JWT secret

```bash
# Generate a strong random secret
openssl rand -hex 32

# Push to PartyKit's secret store (NOT a regular env var — secrets are
# encrypted at rest and never logged)
npx partykit env add JWT_SECRET
# Paste the secret when prompted
```

Without `JWT_SECRET`, the Worker falls back to a hardcoded dev key (intentional — local dev shouldn't need ceremony). The dev key is in plain text in `party/server.ts`; **never deploy to production without setting `JWT_SECRET`**.

### Phase 4 — media attachments to R2 ✅

Attachments no longer ride the WebSocket as base64. The composer uploads bytes to the Worker, which writes them to a Cloudflare R2 bucket (free tier: 10 GB storage + 1M class-A ops/month) under a content-addressed key (`sha256(bytes)`). Identical uploads dedupe automatically. The message envelope only carries the attachment id + the R2 proxy URL.

#### One-time R2 setup

```bash
# Create the R2 bucket (10 GB free tier)
npx wrangler r2 bucket create chitchat-attachments

# Apply the attachments migration
npm run db:migrate:local
npm run db:migrate:remote
```

The bucket binding is already declared in `partykit.json` / `wrangler.toml`. Restart `partykit dev` after running the commands above.

#### What you get

- **10 MB per file**, image or arbitrary mime — server enforces the cap, client refuses earlier so the user gets a fast error.
- **Identical uploads dedupe.** Two users sharing the same JPG fingerprint → one R2 object, two attachment rows.
- **Cache-Control: 5 min** on the blob proxy → Cloudflare's CDN caches in front of the Worker, so repeated views don't burn Worker CPU time.
- **Backward-compatible.** Old Phase 1-3 messages with inlined `dataUrl` keep rendering — `MessageBubble` prefers the new `url` and falls back to `dataUrl` if absent.
- **Orphan sweeper** (`deleteOrphanedAttachments` in `party/attachments-repo.ts`) is ready to wire into a daily cron — uploads that never got attached to a message get deleted after 1 hour, freeing R2 storage.

### Phase 5 — Web Push notifications ✅

Once the recipient closes every ChitChat tab, the in-page Notification path can't reach them. Phase 5 adds Web Push so the user's OS buzzes for an incoming message even when the browser isn't focused.

#### One-time setup

```bash
# 1. Generate a VAPID key pair (one-time, do NOT rotate casually — see below)
npm run vapid:generate

# 2. Apply the migrations (creates push_subscriptions table)
npm run db:migrate:local
npm run db:migrate:remote

# 3. Push the keys + a contact subject to the PartyKit server
npx partykit env add VAPID_PUBLIC_KEY    # paste the public key printed above
npx partykit env add VAPID_PRIVATE_KEY   # paste the private key printed above
npx partykit env add VAPID_SUBJECT       # paste mailto:you@yourdomain.com

# 4. Restart partykit dev so the new env loads
```

The client pulls the public key from `GET /api/push/public-key` on demand, so it never needs to be duplicated into `.env.local` — one source of truth on the server.

#### How it works

- **Service worker** at `/sw.js` registered the first time the user enables notifications in Settings. Handles `push` (shows a notification, but only if no ChitChat tab is focused) and `notificationclick` (refocus existing tab or open `/`).
- **Hand-rolled VAPID JWT** signs each push with Web Crypto (ECDSA P-256 + SHA-256) — no `web-push` dependency, ~150 LOC in `party/push.ts`.
- **Server fan-out** in `party/server.ts` `onMessage`: when the recipient has no live WebSocket and the envelope is a `message`, every subscription row for that phone gets a payload-less push in parallel. Failures with HTTP 404/410 → row deleted (the push service told us the subscription is dead).
- **Client subscription lifecycle**: subscribe on permission grant in `SettingsSheet`; unsubscribe on disable + on sign-out. Idempotent on the server (ON CONFLICT DO UPDATE).

#### ⚠️ VAPID key rotation

**Don't rotate `VAPID_PRIVATE_KEY` once you have real users.** Every browser that subscribed under the old public key gets silently disconnected — the only way back is for each user to disable + re-enable notifications. Treat it as a one-shot secret unrelated to `JWT_SECRET` (which is safe to rotate any time).

#### Why payload-less pushes?

The W3C Push API encrypts payloads with aes128gcm using the subscription's `p256dh` + `auth` keys. That's another ~100 LOC of crypto we don't strictly need for "your phone buzzed because someone messaged you". The SW shows a generic "New message" toast; the user clicks through to ChitChat. A future phase can swap `sendPush` to include an encrypted JSON payload (`{title, body}`) — the SW already parses JSON if present.

### Phase 6 — Sessions, blocks, status ✅

Three polish bundles that round out the product:

1. **Multi-device sessions UI.** Settings → Active sessions lists every browser currently signed in (one row per refresh token). Each row shows the user-agent label + last-used-at; tap Revoke to sign that device out. Revoking happens server-side by `refresh_hash` (the row's PK — a one-way digest of the actual token, so exposing it doesn't enable impersonation).

2. **Block / unblock.** Tap the block icon in any chat header → confirm dialog → the peer is added to `blocks` table. The server drops every `message` envelope between the pair (symmetric on messages; typing / reactions / receipts pass through but reference messages that were never delivered, so the client ignores them anyway). Unblock from Settings → Blocked. The server caches block lookups in-memory and invalidates on every mutation so message routing stays at one D1 round-trip per pair, lazily.

3. **Status / about-me.** A single short line (max 80 chars) shown next to the peer's name in the chat header. Update from Settings → Status. The new value persists via `POST /api/profile/status` and rides on the `senderProfile` field of every outgoing register / message envelope so connected peers see it without a separate fan-out.

#### Migrations

```bash
npm run db:migrate:local
npm run db:migrate:remote
```

Applies `0006_init_blocks.sql` (blocks table) and `0007_add_user_status.sql` (column-add on `users`). Both are additive — no destructive operations, safe to roll out under live traffic.

#### Block semantics (silent block)

- The blocker doesn't see anything change visually — their messages still appear sent locally (optimistic UI). The server drops them before they reach the recipient.
- The blocked party isn't told. Their own history is unaffected; they just stop hearing from the blocker.
- Unblock is also silent — no notification fires when the relationship is restored.
- Self-block is refused (server returns 400).

### What's NOT in D1 yet

Nothing — all major persisted data lives in D1 now. Phase 7 is cleanup (remove DO storage fallbacks, remove the static OTP backdoor, remove the inline-base64 attachment path, README rewrite). Phase 8 is the next round of features (group chats, voice/video calls, E2E encryption).

## How it's built

| Concern | Choice |
|---|---|
| Build | Vite + SWC + TypeScript (strict, `noUncheckedIndexedAccess`) |
| UI | React 18 + Tailwind CSS, no UI library, design tokens in `src/styles/index.css` |
| Motion | Framer Motion (spring physics, respects `prefers-reduced-motion`) |
| State | Zustand + `persist` middleware (localStorage) |
| Real-time | `BroadcastChannel` — works between tabs in the same browser |
| Persistence | `localStorage`, per-user scoped key |
| Auth | Phone + 4-digit OTP. Mocked locally; swap to Twilio/MessageBird in `useAuth.requestOtp` |

### Real-time path

`src/lib/realtime.ts` is the bus. Today it uses `BroadcastChannel` — instant cross-tab delivery, zero network. The exported surface is:

```ts
publish(event: RealtimeEvent): void
subscribe(listener: (event) => void): () => void
```

To go cross-device, replace the implementation with PartyKit / Socket.io / Pusher / Ably. No caller changes.

### Data model

```
User      { phone, displayName, avatarSeed, createdAt }
Message   { id, from, to, text, createdAt, status }
ChatThread { peer, peerName?, peerAvatarSeed?, lastMessage?, unreadCount }
```

Per-user storage keys:

- `chitchat.auth.v1` — active session
- `chitchat.profiles.v1` — known user profiles (so re-login skips name entry)
- `chitchat.chats.<phone>.v1` — messages + threads for `<phone>`
- `chitchat.theme.v1` — dark/light preference

### Auth flow

```
PhoneLogin → OtpVerify → (first signup) → ProfileSetup → SignedInShell
                       ↓ (return signup)
                       SignedInShell
```

The OTP cell row auto-advances on type, auto-back on empty-backspace, accepts paste, and auto-submits when all four cells fill. The cascade animation on mount stagger-pops the four cells in 60 ms apart.

### Design tokens

Dark mode is the primary aesthetic — deep navy canvas, electric-indigo brand. Light mode is paper-white with the same brand. Both swap via `data-theme` on `<html>`; the inline pre-paint script in `index.html` reads the persisted theme so there's no flash on load.

Sender bubbles use a `linear-gradient(135deg, brand, accent)` with a saturated glow (`shadow-bubble`). Receiver bubbles use the elevated surface tone. Bubble clusters get pinched corners on continuation, opening up on the cluster's last bubble — the iOS Messages pattern.

## Folder layout

```
chitchat/
├── index.html                 # pre-paint theme + brand SVG favicon
├── tailwind.config.ts         # design tokens + animations
├── src/
│   ├── main.tsx
│   ├── App.tsx                # shell + auth-phase router
│   ├── styles/index.css       # tokens + scrollbar + reduced-motion
│   ├── types.ts               # User, Message, ChatThread, RealtimeEvent
│   ├── lib/
│   │   ├── utils.ts           # phone normalize, time format, bubble grouper
│   │   └── realtime.ts        # publish/subscribe bus
│   ├── hooks/
│   │   ├── useAuth.ts         # phone/OTP/profile state machine
│   │   ├── useChats.ts        # threads + messages + realtime wiring
│   │   └── useTheme.ts
│   └── components/
│       ├── PhoneLogin.tsx
│       ├── OtpVerify.tsx
│       ├── ProfileSetup.tsx
│       ├── ChatList.tsx
│       ├── ChatView.tsx
│       ├── MessageBubble.tsx
│       ├── ComposeBar.tsx
│       └── ui/
│           ├── Avatar.tsx
│           └── Button.tsx
```

## What's deferred (and how to land it)

- **Real SMS** — swap `useAuth.requestOtp` to call a Twilio Verify endpoint. The local store keeps `pendingPhone`, so `verifyOtp` only needs to be made to POST the code instead of "trust any 4 digits."
- **Cross-device real-time** — swap `src/lib/realtime.ts` to talk to PartyKit / Socket.io / Pusher / Ably. The `publish` / `subscribe` surface is intentionally narrow.
- **End-to-end encryption** — Signal Protocol layer between `useChats.send` and `publish`. Independent project.
- **Media + voice** — file uploads + WebRTC. Each is its own week.
- **Group chats** — would require a `Group { id, members[] }` type and routing on `to: groupId` instead of phone.

## Notes

- Reduced motion is respected globally via the `@media (prefers-reduced-motion: reduce)` block — every framer-motion animation collapses to 0.001 ms.
- The OTP screen sets `autoComplete="one-time-code"` on each cell so iOS/Android can suggest the code from the SMS preview.
- Phone numbers normalize to digits-only on input; display formatting happens at render only.
- Storage is per-phone — signing out of one account and into another doesn't leak messages.
