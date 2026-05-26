/**
 * ChitChat PartyKit relay + user registry + presence.
 *
 * One global room (``main``). Each client identifies on connect via the
 * ``phone`` query parameter.
 *
 * Per-room state (Durable Object storage):
 *   ``inbox:<phone>``   → Envelope[]   queue for offline recipients
 *   ``user:<phone>``    → SenderProfile
 *   ``uid:<userId>``    → phone (secondary index)
 *   ``lastSeen:<phone>``→ number (ms; written on disconnect)
 *
 * Per-room in-memory state:
 *   ``phoneToConnId``   → live connections
 *   ``presenceSubs``    → connId → Set<phone>; whose presence each
 *                         connection wants to track. Server pushes
 *                         ``presence`` to a connection when any phone
 *                         in their sub-set comes online / offline.
 *
 * Envelope kinds: ``src/types.ts`` is the source of truth — keep this
 * file in sync.
 */

import type * as Party from "partykit/server";
import {
  attachAttachmentToMessage as repoAttachToMessage,
  findAttachment as repoFindAttachment,
  insertAttachment as repoInsertAttachment,
} from "./attachments-repo.js";
import {
  JwtError,
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from "./auth.js";
import {
  addBlock,
  isBlockedEither,
  listBlockedBy,
  removeBlock,
} from "./blocks-repo.js";
import {
  applyDelete as repoApplyDelete,
  applyEdit as repoApplyEdit,
  applyReaction as repoApplyReaction,
  applyReceipt as repoApplyReceipt,
  insertMessage as repoInsertMessage,
  listMessagesBetween as repoListMessagesBetween,
  listRecentMessagesForUser as repoListRecentMessagesForUser,
  listUndeliveredFor as repoListUndeliveredFor,
} from "./messages-repo.js";
import {
  deletePushSubscription,
  listSubscriptionsForPhone,
  touchPushSubscription,
  upsertPushSubscription,
} from "./push-repo.js";
import { sendPush } from "./push.js";
import {
  createSession,
  findActiveSession,
  listSessionsForPhone,
  revokeSession,
  revokeSessionByHashForPhone,
  touchSession,
} from "./sessions-repo.js";
import {
  type D1Like,
  findUserByPhone,
  findUserByUserId,
  stampLastSeen,
  updateUserStatus,
  upsertUser,
} from "./users-repo.js";

/** Minimal subset of the R2Bucket API. Keeps the server file free of
 *  the full ``@cloudflare/workers-types`` R2Bucket import and lets us
 *  duck-type the binding at runtime. */
interface R2Like {
  put(
    key: string,
    body: ArrayBuffer | ReadableStream<Uint8Array>,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{
    body: ReadableStream<Uint8Array> | null;
    httpMetadata?: { contentType?: string };
    size: number;
  } | null>;
}

function getR2(room: Party.Room): R2Like | null {
  const ctx = (room as unknown as { context?: Record<string, unknown> }).context;
  const bucket = ctx?.["MEDIA"];
  if (!bucket || typeof bucket !== "object") return null;
  if (
    typeof (bucket as { put?: unknown }).put !== "function" ||
    typeof (bucket as { get?: unknown }).get !== "function"
  ) {
    return null;
  }
  return bucket as R2Like;
}

/** Hard cap on a single uploaded file. 10 MB. Matches the practical
 *  limit of a multipart body the Worker can handle without running
 *  out of CPU time on the free tier. */
const ATTACH_MAX_BYTES = 10 * 1024 * 1024;

/**
 * Static OTP used by the demo. Production replaces this with a Twilio
 * Verify / Firebase Phone Auth round-trip; only this constant + the
 * ``verify-otp`` handler need to change.
 */
const STATIC_OTP = "8520";

/** Dev fallback secret. NEVER ship to production. Real deployments
 *  set ``JWT_SECRET`` via ``wrangler secret put JWT_SECRET``. */
const DEV_JWT_SECRET = "chitchat-dev-only-secret-not-for-prod-xxxxxxx";

function jwtSecret(room: Party.Room): string {
  // PartyKit exposes vars + secrets via ``room.context.vars``. Cast
  // through unknown so we don't need a global types augmentation
  // just for one optional secret.
  const ctx = (room as unknown as { context?: { vars?: Record<string, string> } }).context;
  const v = ctx?.vars?.["JWT_SECRET"];
  return typeof v === "string" && v.length >= 16 ? v : DEV_JWT_SECRET;
}

/** Resolve the VAPID key pair from PartyKit env. Both keys must be
 *  present + look right (base64url of correct length) — otherwise we
 *  return ``null`` and the push path quietly skips. The receiving
 *  client still gets the in-page chime if the tab is open. */
interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}
function vapidConfig(room: Party.Room): VapidConfig | null {
  const ctx = (room as unknown as { context?: { vars?: Record<string, string> } }).context;
  const pub = ctx?.vars?.["VAPID_PUBLIC_KEY"];
  const priv = ctx?.vars?.["VAPID_PRIVATE_KEY"];
  const subjectRaw = ctx?.vars?.["VAPID_SUBJECT"];
  if (typeof pub !== "string" || pub.length < 80) return null;
  if (typeof priv !== "string" || priv.length < 40) return null;
  const subject =
    typeof subjectRaw === "string" && /^(mailto:|https?:)/i.test(subjectRaw)
      ? subjectRaw
      : "mailto:admin@chitchat.example";
  return { publicKey: pub, privateKey: priv, subject };
}

type Phone = string;
type UserId = string;

/** Pull the D1 binding off the Party room context if present. Returns
 *  ``null`` in environments where D1 isn't bound (local dev without
 *  Cloudflare account, unit tests, etc.) so the rest of the server can
 *  treat D1 access as optional. */
function getD1(room: Party.Room): D1Like | null {
  // PartyKit exposes bindings on ``room.context``. The exact field
  // name comes from ``partykit.json``'s ``d1_databases[].binding``.
  // We declared ``"DB"`` there.
  const ctx = (room as unknown as { context?: Record<string, unknown> }).context;
  const db = ctx?.["DB"];
  if (!db || typeof db !== "object") return null;
  // Duck-type check — must have ``prepare``.
  if (typeof (db as { prepare?: unknown }).prepare !== "function") return null;
  return db as D1Like;
}

interface SenderProfile {
  phone: Phone;
  userId: UserId;
  displayName: string;
  avatarSeed: string;
  /** Phase 6 — user-set status text. Hitchhikes on register / message
   *  envelopes so peers see fresh status next time they interact. */
  status?: string | null;
}

interface Message {
  id: string;
  from: Phone;
  to: Phone;
  text: string;
  createdAt: number;
}

type Envelope =
  | { kind: "message"; message: Message; senderProfile?: SenderProfile }
  | { kind: "typing"; from: Phone; to: Phone; isTyping: boolean }
  | {
      kind: "reaction";
      messageId: string;
      from: Phone;
      to: Phone;
      reactor: Phone;
      emoji: string;
      op: "add" | "remove";
    }
  | { kind: "register"; profile: SenderProfile }
  | { kind: "search"; requestId: string; userId: UserId }
  | { kind: "searchResult"; requestId: string; user: SenderProfile | null }
  | {
      kind: "edit";
      messageId: string;
      from: Phone;
      to: Phone;
      text: string;
      editedAt: number;
    }
  | { kind: "delete"; messageId: string; from: Phone; to: Phone; deletedAt: number }
  | {
      kind: "receipt";
      from: Phone;
      to: Phone;
      op: "delivered" | "read";
      upToCreatedAt: number;
      ackAt: number;
    }
  | {
      kind: "presence";
      phone: Phone;
      online: boolean;
      lastSeen?: number;
    }
  | { kind: "presenceSubscribe"; phones: Phone[] };

function inboxKey(phone: Phone): string {
  return `inbox:${phone}`;
}
function userKey(phone: Phone): string {
  return `user:${phone}`;
}
function uidKey(userId: UserId): string {
  return `uid:${userId.toLowerCase()}`;
}
function lastSeenKey(phone: Phone): string {
  return `lastSeen:${phone}`;
}

export default class ChitChatServer implements Party.Server {
  private phoneToConnId = new Map<Phone, string>();
  /** connId → set of phones that connection wants presence updates for. */
  private presenceSubs = new Map<string, Set<Phone>>();
  /** Phase 6 — in-memory block cache. Key is the (sender, recipient)
   *  ordered pair; value is whether the pair is blocked in EITHER
   *  direction. Lazily populated on the first lookup per pair, fully
   *  invalidated on every block / unblock mutation. PartyKit's
   *  single-instance-per-room-name model means this cache stays
   *  coherent — if we ever shard rooms, swap to a pub/sub invalidate.
   *  Cap entries by clearing on mutation so the map can't grow without
   *  bound. */
  private blockCache = new Map<string, boolean>();

  constructor(readonly room: Party.Room) {}

  private blockCacheKey(a: Phone, b: Phone): string {
    return a < b ? `${a}::${b}` : `${b}::${a}`;
  }

  /** Cached wrapper around ``isBlockedEither``. Hit on every inbound
   *  message envelope, so D1 round-trips would compound — we cache the
   *  bool until any block mutation invalidates everything. */
  private async isPairBlocked(
    db: D1Like | null,
    a: Phone,
    b: Phone,
  ): Promise<boolean> {
    if (!db || a === b) return false;
    const key = this.blockCacheKey(a, b);
    const cached = this.blockCache.get(key);
    if (cached !== undefined) return cached;
    const blocked = await isBlockedEither(db, a, b);
    this.blockCache.set(key, blocked);
    return blocked;
  }

  private invalidateBlockCache(): void {
    this.blockCache.clear();
  }

  async onConnect(
    conn: Party.Connection,
    ctx: Party.ConnectionContext,
  ): Promise<void> {
    const url = new URL(ctx.request.url);
    // Phase 3: prefer ``?token=<jwt>`` over ``?phone=<phone>``. JWT
    // verification gives us a server-issued, signature-checked
    // identity; the legacy phone query is only honored as a
    // backwards-compat path until Phase 7 cleanup. Browser WebSocket
    // clients can't easily set Authorization headers, so the token
    // travels in the query string.
    const token = url.searchParams.get("token");
    let phone: string | null = null;
    if (token) {
      try {
        const payload = await verifyAccessToken(token, jwtSecret(this.room));
        phone = payload.sub;
      } catch {
        conn.close(1008, "Bad or expired token");
        return;
      }
    } else {
      phone = url.searchParams.get("phone");
    }
    if (!phone) {
      conn.close(1008, "Missing ?token= (or legacy ?phone=) query param");
      return;
    }
    (conn as Party.Connection & { phone?: string }).phone = phone;
    this.phoneToConnId.set(phone, conn.id);

    // ── D1-backed inbox flush (Phase 2) ───────────────────────────
    // Replaces the legacy DO-storage queue when D1 is bound. We send
    // every message addressed to this phone where delivered_at is
    // still null — the client's id-dedup will catch any it already
    // has (via localStorage), and the client's auto-``delivered``
    // receipt will flip the DB column so we don't resend next time.
    const db = getD1(this.room);
    if (db) {
      const undelivered = await repoListUndeliveredFor(db, phone);
      for (const msg of undelivered) {
        try {
          conn.send(
            JSON.stringify({ kind: "message", message: msg }),
          );
        } catch {
          // Connection died mid-flush — leave the rows undelivered;
          // they'll be picked up on the next connect.
          return;
        }
      }
    }

    // ── Legacy DO-inbox flush ────────────────────────────────────
    // Drains anything queued before D1 was bound (or while D1 was
    // unavailable). Removed in Phase 7 cleanup once we're confident
    // D1 has settled.
    const inbox = (await this.room.storage.get<Envelope[]>(inboxKey(phone))) ?? [];
    if (inbox.length > 0) {
      for (const env of inbox) {
        try {
          conn.send(JSON.stringify(env));
        } catch {
          return;
        }
      }
      await this.room.storage.delete(inboxKey(phone));
    }

    // Tell anyone subscribed to OUR presence that we're online.
    this.broadcastPresence({ kind: "presence", phone, online: true });
  }

  async onClose(conn: Party.Connection): Promise<void> {
    const phone = (conn as Party.Connection & { phone?: string }).phone;
    if (phone && this.phoneToConnId.get(phone) === conn.id) {
      this.phoneToConnId.delete(phone);
      this.presenceSubs.delete(conn.id);
      const lastSeen = Date.now();
      await this.room.storage.put(lastSeenKey(phone), lastSeen);
      // D1 write-through — same value, persistent across DO churn.
      await stampLastSeen(getD1(this.room), phone);
      this.broadcastPresence({ kind: "presence", phone, online: false, lastSeen });
    }
  }

  async onMessage(payload: string, sender: Party.Connection): Promise<void> {
    let env: Envelope;
    try {
      env = JSON.parse(payload) as Envelope;
    } catch {
      return;
    }
    if (!isValidEnvelope(env)) return;

    const senderPhone = (sender as Party.Connection & { phone?: string }).phone;

    // ── Registry RPCs ─────────────────────────────────────────────────
    if (env.kind === "register") {
      await this.handleRegister(env, senderPhone);
      return;
    }
    if (env.kind === "search") {
      await this.handleSearch(env, sender);
      return;
    }
    if (env.kind === "presenceSubscribe") {
      await this.handlePresenceSubscribe(env, sender);
      return;
    }

    // ── Spoof guards ────────────────────────────────────────────────
    if (env.kind === "message" && senderPhone && env.message.from !== senderPhone) return;
    if (env.kind === "typing" && senderPhone && env.from !== senderPhone) return;
    if (env.kind === "reaction" && senderPhone && env.reactor !== senderPhone) return;
    if (env.kind === "edit" && senderPhone && env.from !== senderPhone) return;
    if (env.kind === "delete" && senderPhone && env.from !== senderPhone) return;
    if (env.kind === "receipt" && senderPhone && env.from !== senderPhone) return;

    // ── Block enforcement (Phase 6) ───────────────────────────────
    // Drop ``message`` envelopes when EITHER party has blocked the
    // other. Silent drop — no error response, the blocked party can't
    // tell whether the message landed in the void or just hasn't been
    // read yet. Only ``message`` is enforced; typing / reactions /
    // edits / deletes pass through (graceful-degrade — they reference
    // messages that were never delivered, so the receiving client
    // ignores them anyway). Receipts come from the recipient TO the
    // sender so they don't trigger the block — they confirm an
    // un-blocked direction.
    if (env.kind === "message") {
      const db = getD1(this.room);
      const blocked = await this.isPairBlocked(db, env.message.from, env.message.to);
      if (blocked) return;
    }

    // ── D1 write-through path (Phase 2) ────────────────────────────
    // Persist before routing so a worker crash mid-handler still leaves
    // the message in durable storage. The repo functions are no-ops
    // when D1 isn't bound, so the legacy in-memory + DO-inbox path
    // continues to work unchanged.
    const db = getD1(this.room);
    if (db) {
      if (env.kind === "message") {
        await repoInsertMessage(db, env.message);
        // Phase 4: link any attachments to this message so the orphan
        // sweeper doesn't garbage-collect them. Attachment ids come
        // from the client's earlier ``POST /api/attachments`` calls.
        const atts = (env.message as { attachments?: { id?: string }[] }).attachments;
        if (Array.isArray(atts)) {
          for (const att of atts) {
            if (typeof att?.id === "string") {
              await repoAttachToMessage(db, att.id, env.message.id);
            }
          }
        }
      } else if (env.kind === "edit") {
        await repoApplyEdit(db, {
          messageId: env.messageId,
          from: env.from,
          text: env.text,
          editedAt: env.editedAt,
        });
      } else if (env.kind === "delete") {
        await repoApplyDelete(db, {
          messageId: env.messageId,
          from: env.from,
          deletedAt: env.deletedAt,
        });
      } else if (env.kind === "reaction") {
        await repoApplyReaction(db, {
          messageId: env.messageId,
          reactor: env.reactor,
          emoji: env.emoji,
          op: env.op,
        });
      } else if (env.kind === "receipt") {
        await repoApplyReceipt(db, {
          from: env.from,
          to: env.to,
          op: env.op,
          upToCreatedAt: env.upToCreatedAt,
          ackAt: env.ackAt,
        });
      }
    }

    // ── Determine recipient ─────────────────────────────────────────
    let toPhone: Phone | null = null;
    if (env.kind === "message") toPhone = env.message.to;
    else if (env.kind === "typing") toPhone = env.to;
    else if (env.kind === "reaction") toPhone = env.to;
    else if (env.kind === "edit") toPhone = env.to;
    else if (env.kind === "delete") toPhone = env.to;
    else if (env.kind === "receipt") toPhone = env.to;
    if (!toPhone) return;

    const targetConnId = this.phoneToConnId.get(toPhone);
    if (targetConnId) {
      const targetConn = this.room.getConnection(targetConnId);
      if (targetConn) {
        targetConn.send(JSON.stringify(env));
        return;
      }
    }

    // Recipient offline — queue durable envelopes only.
    if (
      env.kind === "message" ||
      env.kind === "reaction" ||
      env.kind === "edit" ||
      env.kind === "delete"
    ) {
      const inbox =
        (await this.room.storage.get<Envelope[]>(inboxKey(toPhone))) ?? [];
      inbox.push(env);
      const capped = inbox.slice(-200);
      await this.room.storage.put(inboxKey(toPhone), capped);
    }
    // ``typing``, ``receipt``, ``presence`` are ephemeral — never queue.

    // ── Web Push fan-out (Phase 5) ────────────────────────────────
    // Only for ``message`` envelopes — edits / deletes / reactions
    // don't warrant a "wake the user's phone" buzz. The check is
    // ``!phoneToConnId.has(toPhone)`` (which we already know is true
    // inside this branch — we're here precisely because there was no
    // live socket). Fire-and-forget; we don't await so message
    // routing latency isn't bound to the push service round-trip.
    if (env.kind === "message" && db) {
      this.firePushForOfflineRecipient(toPhone, db).catch(() => {
        /* push is best-effort; swallow */
      });
    }
  }

  /** Fan a payload-less push to every device this phone has registered.
   *  Best-effort: VAPID config missing → silent skip. Push service
   *  returns 410 → delete the dead subscription. */
  private async firePushForOfflineRecipient(
    toPhone: string,
    db: D1Like,
  ): Promise<void> {
    const vapid = vapidConfig(this.room);
    if (!vapid) return;
    const subs = await listSubscriptionsForPhone(db, toPhone);
    if (subs.length === 0) return;
    // Parallel — push services are independent endpoints. Each call
    // is bounded by its own timeout inside ``sendPush``.
    await Promise.all(
      subs.map(async (s) => {
        const r = await sendPush(s.endpoint, vapid.publicKey, vapid.privateKey, vapid.subject);
        if (r.ok) {
          await touchPushSubscription(db, s.endpoint);
        } else if (r.gone) {
          await deletePushSubscription(db, s.endpoint);
        }
        // Non-gone failures (5xx, 429) are dropped — the push service
        // will eventually retry on its own or the next inbound
        // message gives us another shot.
      }),
    );
  }

  /* ──────────────────────────────────────────────────────────────────
   * HTTP routes (Phase 2)
   *
   * The same Worker that handles WebSocket connections also serves
   * REST endpoints under ``/parties/main/main/api/*``. PartyKit calls
   * this method for any non-upgrade HTTP request to the room URL.
   *
   * AUTH (Phase 3): authenticated routes require a Bearer JWT in the
   * ``Authorization`` header. Returns 401 if missing / malformed /
   * expired. Legacy ``?phone=`` fallback is still accepted on read
   * routes for migration; will be removed in Phase 7 cleanup.
   * ────────────────────────────────────────────────────────────── */

  async onRequest(req: Party.Request): Promise<Response> {
    const url = new URL(req.url);
    const prefixMatch = url.pathname.match(/^\/parties\/[^/]+\/[^/]+(.*)$/);
    const route = prefixMatch?.[1] ?? url.pathname;
    const cors: HeadersInit = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const db = getD1(this.room);
    const secret = jwtSecret(this.room);

    // ── Auth routes (no token required) ──────────────────────────
    if (req.method === "POST" && route === "/api/auth/verify-otp") {
      return this.handleVerifyOtp(req, db, secret, cors);
    }
    if (req.method === "POST" && route === "/api/auth/refresh") {
      return this.handleRefresh(req, db, secret, cors);
    }
    if (req.method === "POST" && route === "/api/auth/logout") {
      return this.handleLogout(req, db, cors);
    }

    // ── Authenticated read routes ────────────────────────────────
    // Read identity from the Authorization header first; fall back
    // to ``?phone=`` query for Phase 2 clients during migration.
    const authedPhone = await this.identifyRequest(req, url, secret);

    if (req.method === "GET" && route === "/api/messages/recent") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      const limit = clampInt(url.searchParams.get("limit"), 500, 1, 1000);
      const rows = await repoListRecentMessagesForUser(db, authedPhone, limit);
      return json({ messages: rows }, 200, cors);
    }

    if (req.method === "GET" && route === "/api/messages/between") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      const peer = url.searchParams.get("peer");
      if (!peer) return json({ error: "missing peer" }, 400, cors);
      const before = url.searchParams.get("before");
      const limit = clampInt(url.searchParams.get("limit"), 50, 1, 200);
      const rows = await repoListMessagesBetween(
        db,
        authedPhone,
        peer,
        before ? Number(before) : undefined,
        limit,
      );
      return json({ messages: rows }, 200, cors);
    }

    // ── Attachments (Phase 4) ─────────────────────────────────────
    if (req.method === "POST" && route === "/api/attachments") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleAttachmentUpload(req, db, authedPhone, cors);
    }
    if (req.method === "GET") {
      // /api/attachments/<id>/blob — proxy-stream from R2.
      const m = route.match(/^\/api\/attachments\/([a-zA-Z0-9_-]+)\/blob$/);
      if (m?.[1]) {
        return this.handleAttachmentDownload(m[1], db, cors);
      }
    }

    // ── Push subscriptions (Phase 5) ──────────────────────────────
    // ``GET /api/push/public-key`` is unauthenticated so the client
    // can pull the VAPID public key during the subscribe flow without
    // needing a token yet (it's harmless to expose — the public key
    // is by definition public).
    if (req.method === "GET" && route === "/api/push/public-key") {
      const vapid = vapidConfig(this.room);
      if (!vapid) return json({ error: "push not configured" }, 503, cors);
      return json({ publicKey: vapid.publicKey }, 200, cors);
    }
    if (req.method === "POST" && route === "/api/push/subscribe") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handlePushSubscribe(req, db, authedPhone, cors);
    }
    if (req.method === "POST" && route === "/api/push/unsubscribe") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handlePushUnsubscribe(req, db, cors);
    }

    // ── Sessions list / revoke (Phase 6) ──────────────────────────
    if (req.method === "GET" && route === "/api/sessions") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleSessionsList(db, authedPhone, cors);
    }
    if (req.method === "POST" && route === "/api/sessions/revoke") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleSessionRevoke(req, db, authedPhone, cors);
    }

    // ── Block list / mutate (Phase 6) ─────────────────────────────
    if (req.method === "GET" && route === "/api/blocks") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleBlocksList(db, authedPhone, cors);
    }
    if (req.method === "POST" && route === "/api/blocks") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleBlockAdd(req, db, authedPhone, cors);
    }
    if (req.method === "DELETE") {
      const m = route.match(/^\/api\/blocks\/(.+)$/);
      if (m?.[1]) {
        if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
        return this.handleBlockRemove(decodeURIComponent(m[1]), db, authedPhone, cors);
      }
    }

    // ── Profile status (Phase 6) ──────────────────────────────────
    if (req.method === "POST" && route === "/api/profile/status") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleStatusUpdate(req, db, authedPhone, cors);
    }
    if (req.method === "GET" && route === "/api/profile/me") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleProfileMe(db, authedPhone, cors);
    }

    return new Response("not found", { status: 404, headers: cors });
  }

  /** GET /api/sessions — list active sessions for the calling phone.
   *  ``refreshHash`` is the row's PK and is safe to expose: it's a
   *  one-way digest of the actual refresh token, so leaking it doesn't
   *  enable impersonation. The client uses it as the identifier when
   *  revoking a row. */
  private async handleSessionsList(
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ sessions: [] }, 200, cors);
    const rows = await listSessionsForPhone(db, phone);
    const sessions = rows.map((r) => ({
      refreshHash: r.refreshHash,
      deviceLabel: r.deviceLabel,
      createdAt: r.createdAt,
      lastUsedAt: r.lastUsedAt,
      expiresAt: r.expiresAt,
    }));
    return json({ sessions }, 200, cors);
  }

  /** POST /api/sessions/revoke — body: { refreshHash }. Refuses if
   *  the hash belongs to a different phone (404, so the caller can't
   *  enumerate other users' sessions). */
  private async handleSessionRevoke(
    req: Party.Request,
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ error: "db not configured" }, 503, cors);
    let body: { refreshHash?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.refreshHash !== "string" || body.refreshHash.length < 16) {
      return json({ error: "missing refreshHash" }, 400, cors);
    }
    const ok = await revokeSessionByHashForPhone(db, phone, body.refreshHash);
    if (!ok) return json({ error: "not found" }, 404, cors);
    return json({ ok: true }, 200, cors);
  }

  /** GET /api/blocks — list every phone the caller has blocked. */
  private async handleBlocksList(
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ blocks: [] }, 200, cors);
    const rows = await listBlockedBy(db, phone);
    return json({ blocks: rows }, 200, cors);
  }

  /** POST /api/blocks — body: { phone: <phone to block> }. Idempotent
   *  add. Invalidates the in-memory block cache so the next message
   *  envelope picks up the new state. */
  private async handleBlockAdd(
    req: Party.Request,
    db: D1Like | null,
    blocker: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ error: "db not configured" }, 503, cors);
    let body: { phone?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.phone !== "string" || !/^\+?\d{4,15}$/.test(body.phone)) {
      return json({ error: "bad phone" }, 400, cors);
    }
    if (body.phone === blocker) {
      return json({ error: "cannot block yourself" }, 400, cors);
    }
    await addBlock(db, blocker, body.phone);
    this.invalidateBlockCache();
    return json({ ok: true }, 200, cors);
  }

  /** DELETE /api/blocks/:phone — remove the block. URL-encoded phone
   *  since ``+`` is a reserved URL char. */
  private async handleBlockRemove(
    blocked: string,
    db: D1Like | null,
    blocker: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ error: "db not configured" }, 503, cors);
    await removeBlock(db, blocker, blocked);
    this.invalidateBlockCache();
    return json({ ok: true }, 200, cors);
  }

  /** POST /api/profile/status — body: { status: string }. Clamps to 80
   *  chars, treats empty as a clear. Echoes the stored value back so
   *  the client UI can show the trimmed result. */
  private async handleStatusUpdate(
    req: Party.Request,
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ error: "db not configured" }, 503, cors);
    let body: { status?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.status !== "string") {
      return json({ error: "missing status" }, 400, cors);
    }
    const r = await updateUserStatus(db, phone, body.status);
    return json({ ok: r.ok, status: r.status }, 200, cors);
  }

  /** GET /api/profile/me — return the caller's current profile,
   *  including status. Used by the client on sign-in to hydrate the
   *  status field after a clean install. */
  private async handleProfileMe(
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ profile: null }, 200, cors);
    const row = await findUserByPhone(db, phone);
    if (!row) return json({ profile: null }, 200, cors);
    return json(
      {
        profile: {
          phone: row.phone,
          userId: row.userId,
          displayName: row.displayName,
          avatarSeed: row.avatarSeed,
          status: row.status,
          statusUpdatedAt: row.statusUpdatedAt,
        },
      },
      200,
      cors,
    );
  }

  /** POST /api/push/subscribe
   *
   *  Body: { endpoint, keys: { p256dh, auth } }
   *  Returns: { ok: true }
   *
   *  Idempotent — repeat subscribes with the same ``endpoint`` overwrite
   *  the keys + bump ``last_used_at``. We use the ``Authorization`` JWT
   *  to derive the phone so a malicious client can't subscribe FROM one
   *  account TO another's pushes. */
  private async handlePushSubscribe(
    req: Party.Request,
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ error: "db not configured" }, 503, cors);
    let body: {
      endpoint?: unknown;
      keys?: { p256dh?: unknown; auth?: unknown };
    };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    const endpoint = body.endpoint;
    const p256dh = body.keys?.p256dh;
    const auth = body.keys?.auth;
    if (
      typeof endpoint !== "string" ||
      typeof p256dh !== "string" ||
      typeof auth !== "string"
    ) {
      return json({ error: "missing endpoint or keys" }, 400, cors);
    }
    if (!/^https?:\/\//i.test(endpoint)) {
      return json({ error: "bad endpoint shape" }, 400, cors);
    }
    const ua = req.headers.get("user-agent")?.slice(0, 200) ?? undefined;
    await upsertPushSubscription(db, { endpoint, phone, p256dh, auth, ua });
    return json({ ok: true }, 200, cors);
  }

  /** POST /api/push/unsubscribe
   *
   *  Body: { endpoint }
   *  Returns: { ok: true }
   *
   *  Called by the client on sign-out (or if the user revokes Notification
   *  permission). The endpoint is the identifier; we don't bother
   *  verifying the JWT matches the row's phone because deleting a stale
   *  subscription is a no-op in either direction. */
  private async handlePushUnsubscribe(
    req: Party.Request,
    db: D1Like | null,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ error: "db not configured" }, 503, cors);
    let body: { endpoint?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.endpoint !== "string") {
      return json({ error: "missing endpoint" }, 400, cors);
    }
    await deletePushSubscription(db, body.endpoint);
    return json({ ok: true }, 200, cors);
  }

  /** POST /api/attachments  (multipart/form-data, field name "file")
   *
   *  Stores the upload in R2 under sha256(bytes) — content-addressed
   *  storage means identical uploads dedupe automatically. Writes an
   *  attachment row keyed by a fresh nanoid. Returns a wire-shape
   *  ``Attachment`` matching ``src/types.ts`` so the client can
   *  embed it directly in the next message envelope.
   */
  private async handleAttachmentUpload(
    req: Party.Request,
    db: D1Like | null,
    uploader: string,
    cors: HeadersInit,
  ): Promise<Response> {
    const r2 = getR2(this.room);
    if (!r2) {
      return json({ error: "media storage not configured" }, 503, cors);
    }
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return json({ error: "expected multipart/form-data" }, 400, cors);
    }
    const file = form.get("file");
    if (!(file instanceof File) && !(file instanceof Blob)) {
      return json({ error: "missing file field" }, 400, cors);
    }
    if (file.size > ATTACH_MAX_BYTES) {
      return json(
        { error: `file too large (max ${ATTACH_MAX_BYTES} bytes)` },
        413,
        cors,
      );
    }
    const bytes = await file.arrayBuffer();
    // Content-address: sha256 of the bytes.
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const r2Key = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");

    const mime = file.type || "application/octet-stream";
    const name = (file as File).name ?? null;
    const kind: "image" | "file" = mime.startsWith("image/") ? "image" : "file";

    await r2.put(r2Key, bytes, { httpMetadata: { contentType: mime } });

    const attachmentId = randomId(12);
    await repoInsertAttachment(db, {
      id: attachmentId,
      uploader,
      kind,
      name,
      mime,
      sizeBytes: file.size,
      r2Key,
    });

    // Wire-shape: matches ``src/types.ts`` Attachment with the new
    // ``url`` field (relative; the client resolves against PARTY_HOST).
    const url = `/parties/main/main/api/attachments/${attachmentId}/blob`;
    return json(
      {
        id: attachmentId,
        kind,
        name,
        mime,
        size: file.size,
        url,
      },
      200,
      cors,
    );
  }

  /** GET /api/attachments/<id>/blob — stream bytes from R2.
   *
   *  Sets ``Cache-Control: private, max-age=300`` so the browser
   *  caches the response for 5 min. Cloudflare's CDN also caches in
   *  front of the Worker for any URL pattern returning ``Cache-Control``.
   */
  private async handleAttachmentDownload(
    id: string,
    db: D1Like | null,
    cors: HeadersInit,
  ): Promise<Response> {
    const r2 = getR2(this.room);
    if (!r2) return new Response("media storage not configured", { status: 503 });
    const row = await repoFindAttachment(db, id);
    if (!row) return new Response("not found", { status: 404, headers: cors });
    const obj = await r2.get(row.r2Key);
    if (!obj || !obj.body) {
      return new Response("blob missing", { status: 404, headers: cors });
    }
    return new Response(obj.body, {
      status: 200,
      headers: {
        ...cors,
        "Content-Type": row.mime,
        "Cache-Control": "private, max-age=300",
        ...(row.name ? { "Content-Disposition": `inline; filename="${row.name}"` } : {}),
      },
    });
  }

  /** Resolve the requesting user's phone from the Authorization header
   *  (preferred) or the ``?phone=`` query (legacy fallback). Returns
   *  null when neither is present / valid — caller turns that into a
   *  401 response. */
  private async identifyRequest(
    req: Party.Request,
    url: URL,
    secret: string,
  ): Promise<string | null> {
    const authHeader = req.headers.get("authorization") ?? "";
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match?.[1]) {
      try {
        const payload = await verifyAccessToken(match[1], secret);
        return payload.sub;
      } catch (err) {
        if (err instanceof JwtError) return null;
        return null;
      }
    }
    // Legacy fallback — Phase 7 removes this branch.
    return url.searchParams.get("phone");
  }

  /** POST /api/auth/verify-otp
   *
   *  Body: { phone, otp }
   *  Returns: { token, refreshToken, expiresIn, refreshExpiresAt }
   *
   *  Static-OTP backend. Swap this single function to call Twilio
   *  Verify / Firebase Phone Auth when you're ready for real SMS. */
  private async handleVerifyOtp(
    req: Party.Request,
    db: D1Like | null,
    secret: string,
    cors: HeadersInit,
  ): Promise<Response> {
    let body: { phone?: unknown; otp?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.phone !== "string" || typeof body.otp !== "string") {
      return json({ error: "missing phone or otp" }, 400, cors);
    }
    if (!/^\+?\d{7,15}$/.test(body.phone)) {
      return json({ error: "bad phone shape" }, 400, cors);
    }
    if (body.otp.trim() !== STATIC_OTP) {
      return json({ error: "wrong code" }, 401, cors);
    }

    const token = await signAccessToken(body.phone, secret);
    const refreshRaw = generateRefreshToken();
    const refreshHash = await hashRefreshToken(refreshRaw);
    const deviceLabel = req.headers.get("user-agent")?.slice(0, 120) ?? null;
    const session = await createSession(db, {
      refreshHash,
      phone: body.phone,
      deviceLabel: deviceLabel ?? undefined,
    });
    return json(
      {
        token,
        refreshToken: refreshRaw,
        // Access tokens expire in 15 min (matches signAccessToken).
        expiresIn: 15 * 60,
        refreshExpiresAt: session.expiresAt,
      },
      200,
      cors,
    );
  }

  /** POST /api/auth/refresh
   *
   *  Body: { refreshToken }
   *  Returns: { token, expiresIn }
   *
   *  Swaps a valid refresh token for a fresh access token. Does NOT
   *  rotate the refresh token — keeps things simple; tradeoff is that
   *  if the refresh token leaks, the attacker can mint access tokens
   *  until ``revokeSession`` is called or the 30-day window closes. */
  private async handleRefresh(
    req: Party.Request,
    db: D1Like | null,
    secret: string,
    cors: HeadersInit,
  ): Promise<Response> {
    let body: { refreshToken?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.refreshToken !== "string" || body.refreshToken.length < 32) {
      return json({ error: "missing refresh token" }, 400, cors);
    }
    const hash = await hashRefreshToken(body.refreshToken);
    const session = await findActiveSession(db, hash);
    if (!session) {
      return json({ error: "invalid or expired refresh token" }, 401, cors);
    }
    const token = await signAccessToken(session.phone, secret);
    await touchSession(db, hash);
    return json({ token, expiresIn: 15 * 60 }, 200, cors);
  }

  /** POST /api/auth/logout
   *
   *  Body: { refreshToken }
   *  Returns: { ok: true }
   *
   *  Revokes the refresh token. The current access token remains
   *  valid until its 15-min TTL — acceptable tradeoff: short window,
   *  no need for a token denylist. */
  private async handleLogout(
    req: Party.Request,
    db: D1Like | null,
    cors: HeadersInit,
  ): Promise<Response> {
    let body: { refreshToken?: unknown };
    try {
      body = (await req.json()) as typeof body;
    } catch {
      return json({ error: "invalid body" }, 400, cors);
    }
    if (typeof body.refreshToken === "string") {
      const hash = await hashRefreshToken(body.refreshToken);
      await revokeSession(db, hash);
    }
    return json({ ok: true }, 200, cors);
  }

  /* ─────────────────────────────────────────────────────────────── */

  private async handleRegister(
    env: Extract<Envelope, { kind: "register" }>,
    senderPhone: string | undefined,
  ): Promise<void> {
    if (!senderPhone) return;
    if (env.profile.phone !== senderPhone) return;
    const userId = env.profile.userId.toLowerCase();

    // ── D1 write-through path (Phase 1) ────────────────────────────
    // If the database is bound, D1 is the canonical store; the DO
    // storage below is the legacy fallback we keep alive until Phase
    // 7 cleanup. If D1 refuses the upsert (userId already claimed by
    // another phone), the DO write is also skipped — first-claim
    // wins consistently across both stores.
    const db = getD1(this.room);
    if (db) {
      const result = await upsertUser(db, {
        phone: env.profile.phone,
        userId: env.profile.userId,
        displayName: env.profile.displayName,
        avatarSeed: env.profile.avatarSeed,
      });
      if (!result.ok && result.conflict) return;
    }

    // ── DO storage fallback (legacy) ──────────────────────────────
    const claimedBy = await this.room.storage.get<string>(uidKey(userId));
    if (claimedBy && claimedBy !== senderPhone) return;
    const existing = await this.room.storage.get<SenderProfile>(userKey(senderPhone));
    if (existing && existing.userId.toLowerCase() !== userId) {
      await this.room.storage.delete(uidKey(existing.userId.toLowerCase()));
    }
    await this.room.storage.put(userKey(senderPhone), env.profile);
    await this.room.storage.put(uidKey(userId), senderPhone);
  }

  private async handleSearch(
    env: Extract<Envelope, { kind: "search" }>,
    sender: Party.Connection,
  ): Promise<void> {
    const normalized = env.userId.trim().toLowerCase();
    let user: SenderProfile | null = null;

    // ── Read-first: D1, then DO fallback ────────────────────────────
    const db = getD1(this.room);
    if (db && normalized) {
      const row = await findUserByUserId(db, normalized);
      if (row) {
        // D1 row → SenderProfile (the wire shape).
        user = {
          phone: row.phone,
          userId: row.userId,
          displayName: row.displayName,
          avatarSeed: row.avatarSeed,
        };
      }
    }

    // Fall back to DO storage if D1 didn't find the user (typically
    // because D1 isn't bound, OR the user signed up before the D1
    // migration). Both stores converge over time; this path goes away
    // in Phase 7.
    if (!user && normalized) {
      const phone = await this.room.storage.get<string>(uidKey(normalized));
      if (phone) {
        user = (await this.room.storage.get<SenderProfile>(userKey(phone))) ?? null;
      }
    }

    const reply: Envelope = {
      kind: "searchResult",
      requestId: env.requestId,
      user,
    };
    try {
      sender.send(JSON.stringify(reply));
    } catch {
      // dropped
    }
  }

  /** Track which phones this connection wants presence updates for, and
   *  reply with the current state for each. */
  private async handlePresenceSubscribe(
    env: Extract<Envelope, { kind: "presenceSubscribe" }>,
    sender: Party.Connection,
  ): Promise<void> {
    const set = new Set(env.phones);
    this.presenceSubs.set(sender.id, set);

    for (const phone of set) {
      const online = this.phoneToConnId.has(phone);
      let lastSeen: number | undefined;
      if (!online) {
        lastSeen = (await this.room.storage.get<number>(lastSeenKey(phone))) ?? undefined;
      }
      const snapshot: Envelope = { kind: "presence", phone, online, lastSeen };
      try {
        sender.send(JSON.stringify(snapshot));
      } catch {
        return;
      }
    }
  }

  /** Push a presence envelope to every connection that has subscribed to
   *  the phone in question. Cheap enough to walk all subs because the
   *  connection count is small for a 1:1 chat demo. */
  private broadcastPresence(env: Extract<Envelope, { kind: "presence" }>): void {
    for (const [connId, subs] of this.presenceSubs) {
      if (!subs.has(env.phone)) continue;
      const conn = this.room.getConnection(connId);
      if (!conn) continue;
      try {
        conn.send(JSON.stringify(env));
      } catch {
        // swallow — connection probably about to close
      }
    }
  }
}

ChitChatServer satisfies Party.Worker;

/* ────────────────────────────────────────────────────────────────────── */

/** Minimal JSON Response helper — sets CORS + content-type. */
function json(body: unknown, status = 200, extraHeaders: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

/** Generate a short url-safe random id (lowercase alphanumeric).
 *  Used for fresh attachment ids server-side. */
function randomId(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

/** Parse a query-param integer, clamp into [min, max], fall back to
 *  ``fallback`` for missing / non-numeric values. */
function clampInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function isValidEnvelope(v: unknown): v is Envelope {
  if (!v || typeof v !== "object" || !("kind" in v)) return false;
  const e = v as { kind: string };
  if (e.kind === "message") {
    const m = (v as { message?: unknown }).message;
    if (!m || typeof m !== "object") return false;
    const mm = m as Record<string, unknown>;
    return (
      typeof mm.id === "string" &&
      typeof mm.from === "string" &&
      typeof mm.to === "string" &&
      typeof mm.text === "string" &&
      typeof mm.createdAt === "number"
    );
  }
  if (e.kind === "typing") {
    const t = v as Record<string, unknown>;
    return (
      typeof t.from === "string" &&
      typeof t.to === "string" &&
      typeof t.isTyping === "boolean"
    );
  }
  if (e.kind === "reaction") {
    const r = v as Record<string, unknown>;
    return (
      typeof r.messageId === "string" &&
      typeof r.from === "string" &&
      typeof r.to === "string" &&
      typeof r.reactor === "string" &&
      typeof r.emoji === "string" &&
      (r.op === "add" || r.op === "remove")
    );
  }
  if (e.kind === "register") {
    const p = (v as { profile?: unknown }).profile;
    if (!p || typeof p !== "object") return false;
    const pp = p as Record<string, unknown>;
    return (
      typeof pp.phone === "string" &&
      typeof pp.userId === "string" &&
      typeof pp.displayName === "string" &&
      typeof pp.avatarSeed === "string"
    );
  }
  if (e.kind === "search") {
    const s = v as Record<string, unknown>;
    return typeof s.requestId === "string" && typeof s.userId === "string";
  }
  if (e.kind === "edit") {
    const x = v as Record<string, unknown>;
    return (
      typeof x.messageId === "string" &&
      typeof x.from === "string" &&
      typeof x.to === "string" &&
      typeof x.text === "string" &&
      typeof x.editedAt === "number"
    );
  }
  if (e.kind === "delete") {
    const x = v as Record<string, unknown>;
    return (
      typeof x.messageId === "string" &&
      typeof x.from === "string" &&
      typeof x.to === "string" &&
      typeof x.deletedAt === "number"
    );
  }
  if (e.kind === "receipt") {
    const x = v as Record<string, unknown>;
    return (
      typeof x.from === "string" &&
      typeof x.to === "string" &&
      (x.op === "delivered" || x.op === "read") &&
      typeof x.upToCreatedAt === "number" &&
      typeof x.ackAt === "number"
    );
  }
  if (e.kind === "presenceSubscribe") {
    const x = v as Record<string, unknown>;
    return Array.isArray(x.phones) && x.phones.every((p) => typeof p === "string");
  }
  return false;
}
