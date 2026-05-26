/**
 * ChitChat — Cloudflare Worker + Durable Object relay, registry, presence.
 *
 * Ported from PartyKit to a native Cloudflare Workers + Durable Object
 * stack because PartyKit Cloud does not (yet) expose D1 bindings. The
 * URL surface is unchanged so the existing client (partysocket +
 * backend-api.ts) keeps working without modification:
 *
 *   GET  /parties/main/main           (WebSocket upgrade)
 *   ANY  /parties/main/main/api/...   (HTTP routes)
 *
 * The Worker entry routes every request to a singleton Durable Object
 * instance named after the second URL segment (currently always
 * ``"main"``) — this matches PartyKit's one-DO-per-room model.
 *
 * Per-room state (DO storage):
 *   ``inbox:<phone>``   → Envelope[]   queue for offline recipients
 *   ``user:<phone>``    → SenderProfile
 *   ``uid:<userId>``    → phone (secondary index)
 *   ``lastSeen:<phone>``→ number (ms; written on disconnect)
 *
 * Per-connection state (WebSocket Hibernation API attachment):
 *   ``{ phone, presenceSubs: string[] }``
 *
 * Per-room in-memory state (lost on hibernation — best-effort caches):
 *   ``blockCache``  — sender↔recipient block lookups (refilled from D1)
 *
 * Envelope kinds: ``src/types.ts`` is the source of truth — keep this
 * file in sync.
 */

import { DurableObject } from "cloudflare:workers";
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

/** Bindings declared in ``wrangler.toml``. */
export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  CHITCHAT_ROOM: DurableObjectNamespace<ChitChatRoom>;
  JWT_SECRET?: string;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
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

function jwtSecret(env: Env): string {
  const v = env.JWT_SECRET;
  return typeof v === "string" && v.length >= 16 ? v : DEV_JWT_SECRET;
}

interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}
function vapidConfig(env: Env): VapidConfig | null {
  const pub = env.VAPID_PUBLIC_KEY;
  const priv = env.VAPID_PRIVATE_KEY;
  const subjectRaw = env.VAPID_SUBJECT;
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

interface SenderProfile {
  phone: Phone;
  userId: UserId;
  displayName: string;
  avatarSeed: string;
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

/** Shape of the data we attach to each WebSocket via the Hibernation
 *  API. ``presenceSubs`` is a snapshot of the phones the client wants
 *  presence updates for; it's mutated via ``presenceSubscribe`` envelopes. */
interface WsAttachment {
  phone: Phone;
  presenceSubs: Phone[];
}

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
function phoneTag(phone: Phone): string {
  return `phone:${phone}`;
}

/* ────────────────────────────────────────────────────────────────────── *
 * Worker entry: route /parties/:project/:room/... to the DO singleton.
 * ────────────────────────────────────────────────────────────────────── */

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/parties\/[^/]+\/([^/]+)(\/.*)?$/);
    if (!m || !m[1]) {
      return new Response("not found", { status: 404 });
    }
    const roomName = m[1];
    const id = env.CHITCHAT_ROOM.idFromName(roomName);
    const stub = env.CHITCHAT_ROOM.get(id);
    return stub.fetch(req);
  },
};

/* ────────────────────────────────────────────────────────────────────── *
 * Durable Object: one instance per room name (currently always "main").
 * ────────────────────────────────────────────────────────────────────── */

export class ChitChatRoom extends DurableObject<Env> {
  /** Block-cache lives only in memory. Lost on hibernation; refilled
   *  on demand from D1. Acceptable: it's a latency optimization, not a
   *  source of truth. */
  private blockCache = new Map<string, boolean>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
  }

  override async fetch(req: Request): Promise<Response> {
    const upgrade = req.headers.get("Upgrade");
    if (upgrade && upgrade.toLowerCase() === "websocket") {
      return this.handleWebSocketUpgrade(req);
    }
    return this.handleHttp(req);
  }

  /* ────────────────────────────── WebSocket ────────────────────────── */

  private async handleWebSocketUpgrade(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const token = url.searchParams.get("token");
    let phone: Phone | null = null;
    if (token) {
      try {
        const payload = await verifyAccessToken(token, jwtSecret(this.env));
        phone = payload.sub;
      } catch {
        return new Response("Bad or expired token", { status: 401 });
      }
    } else {
      phone = url.searchParams.get("phone");
    }
    if (!phone) {
      return new Response("Missing ?token= (or legacy ?phone=) query param", {
        status: 400,
      });
    }

    // If a previous WebSocket exists for this phone, close it — last
    // connect wins (matches the old PartyKit behavior where the second
    // login bumped the first).
    for (const existing of this.ctx.getWebSockets(phoneTag(phone))) {
      try {
        existing.close(1000, "replaced by newer connection");
      } catch {
        // already closing
      }
    }

    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [phoneTag(phone)]);
    const attachment: WsAttachment = { phone, presenceSubs: [] };
    server.serializeAttachment(attachment);

    // Fire-and-forget the connect handler — we must return the upgrade
    // response synchronously, but the side effects (flushing inbox,
    // broadcasting presence) can run in the background.
    this.ctx.waitUntil(this.onConnect(server, phone));

    return new Response(null, { status: 101, webSocket: client });
  }

  private async onConnect(ws: WebSocket, phone: Phone): Promise<void> {
    // ── D1-backed inbox flush ─────────────────────────────────────
    const db = this.env.DB ?? null;
    if (db) {
      const undelivered = await repoListUndeliveredFor(db, phone);
      for (const msg of undelivered) {
        try {
          ws.send(JSON.stringify({ kind: "message", message: msg }));
        } catch {
          return;
        }
      }
    }

    // ── Legacy DO-inbox flush ────────────────────────────────────
    const inbox =
      (await this.ctx.storage.get<Envelope[]>(inboxKey(phone))) ?? [];
    if (inbox.length > 0) {
      for (const env of inbox) {
        try {
          ws.send(JSON.stringify(env));
        } catch {
          return;
        }
      }
      await this.ctx.storage.delete(inboxKey(phone));
    }

    // Tell anyone subscribed to OUR presence that we're online.
    this.broadcastPresence({ kind: "presence", phone, online: true });
  }

  override async webSocketMessage(
    ws: WebSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    if (typeof message !== "string") return;
    const attach = (ws.deserializeAttachment() as WsAttachment | null) ?? null;
    const senderPhone = attach?.phone;

    let env: Envelope;
    try {
      env = JSON.parse(message) as Envelope;
    } catch {
      return;
    }
    if (!isValidEnvelope(env)) return;

    // ── Registry RPCs ─────────────────────────────────────────────────
    if (env.kind === "register") {
      await this.handleRegister(env, senderPhone);
      return;
    }
    if (env.kind === "search") {
      await this.handleSearch(env, ws);
      return;
    }
    if (env.kind === "presenceSubscribe") {
      await this.handlePresenceSubscribe(env, ws);
      return;
    }

    // ── Spoof guards ────────────────────────────────────────────────
    if (env.kind === "message" && senderPhone && env.message.from !== senderPhone) return;
    if (env.kind === "typing" && senderPhone && env.from !== senderPhone) return;
    if (env.kind === "reaction" && senderPhone && env.reactor !== senderPhone) return;
    if (env.kind === "edit" && senderPhone && env.from !== senderPhone) return;
    if (env.kind === "delete" && senderPhone && env.from !== senderPhone) return;
    if (env.kind === "receipt" && senderPhone && env.from !== senderPhone) return;

    // ── Block enforcement ───────────────────────────────────────────
    if (env.kind === "message") {
      const blocked = await this.isPairBlocked(
        this.env.DB ?? null,
        env.message.from,
        env.message.to,
      );
      if (blocked) return;
    }

    // ── D1 write-through path ──────────────────────────────────────
    const db = this.env.DB ?? null;
    if (db) {
      if (env.kind === "message") {
        await repoInsertMessage(db, env.message);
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

    const targetSockets = this.ctx.getWebSockets(phoneTag(toPhone));
    if (targetSockets.length > 0) {
      const target = targetSockets[0]!;
      try {
        target.send(JSON.stringify(env));
        return;
      } catch {
        // fall through to inbox queue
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
        (await this.ctx.storage.get<Envelope[]>(inboxKey(toPhone))) ?? [];
      inbox.push(env);
      const capped = inbox.slice(-200);
      await this.ctx.storage.put(inboxKey(toPhone), capped);
    }

    // ── Web Push fan-out ───────────────────────────────────────────
    if (env.kind === "message" && db) {
      this.firePushForOfflineRecipient(toPhone, db).catch(() => {
        /* push is best-effort; swallow */
      });
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    _code: number,
    _reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    const attach = (ws.deserializeAttachment() as WsAttachment | null) ?? null;
    const phone = attach?.phone;
    if (!phone) return;
    // Only mark offline if this socket is the current one for the phone
    // (a replace-by-newer-connection close fires for the *old* ws while
    // the new one already holds the tag — checking ``length === 0`` keeps
    // the "online" signal honest).
    const remaining = this.ctx.getWebSockets(phoneTag(phone)).filter((s) => s !== ws);
    if (remaining.length === 0) {
      const lastSeen = Date.now();
      await this.ctx.storage.put(lastSeenKey(phone), lastSeen);
      await stampLastSeen(this.env.DB ?? null, phone);
      this.broadcastPresence({ kind: "presence", phone, online: false, lastSeen });
    }
  }

  override async webSocketError(_ws: WebSocket, _err: unknown): Promise<void> {
    // Hibernation invokes webSocketClose right after this — let that
    // handler do the cleanup.
  }

  /* ───────────────────────────── HTTP routes ───────────────────────── */

  private async handleHttp(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const prefixMatch = url.pathname.match(/^\/parties\/[^/]+\/[^/]+(.*)$/);
    const route = prefixMatch?.[1] ?? url.pathname;
    const cors: HeadersInit = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };
    if (req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const db = this.env.DB ?? null;
    const secret = jwtSecret(this.env);

    if (req.method === "POST" && route === "/api/auth/verify-otp") {
      return this.handleVerifyOtp(req, db, secret, cors);
    }
    if (req.method === "POST" && route === "/api/auth/refresh") {
      return this.handleRefresh(req, db, secret, cors);
    }
    if (req.method === "POST" && route === "/api/auth/logout") {
      return this.handleLogout(req, db, cors);
    }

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

    if (req.method === "POST" && route === "/api/attachments") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleAttachmentUpload(req, db, authedPhone, cors);
    }
    if (req.method === "GET") {
      const m = route.match(/^\/api\/attachments\/([a-zA-Z0-9_-]+)\/blob$/);
      if (m?.[1]) {
        return this.handleAttachmentDownload(m[1], db, cors);
      }
    }

    if (req.method === "GET" && route === "/api/push/public-key") {
      const vapid = vapidConfig(this.env);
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

    if (req.method === "GET" && route === "/api/sessions") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleSessionsList(db, authedPhone, cors);
    }
    if (req.method === "POST" && route === "/api/sessions/revoke") {
      if (!authedPhone) return json({ error: "unauthenticated" }, 401, cors);
      return this.handleSessionRevoke(req, db, authedPhone, cors);
    }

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

  /* ───────────────────────── Block-cache helpers ───────────────────── */

  private blockCacheKey(a: Phone, b: Phone): string {
    return a < b ? `${a}::${b}` : `${b}::${a}`;
  }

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

  /* ───────────────────────── Push fan-out ──────────────────────────── */

  private async firePushForOfflineRecipient(
    toPhone: Phone,
    db: D1Like,
  ): Promise<void> {
    const vapid = vapidConfig(this.env);
    if (!vapid) return;
    const subs = await listSubscriptionsForPhone(db, toPhone);
    if (subs.length === 0) return;
    await Promise.all(
      subs.map(async (s) => {
        const r = await sendPush(
          s.endpoint,
          vapid.publicKey,
          vapid.privateKey,
          vapid.subject,
        );
        if (r.ok) {
          await touchPushSubscription(db, s.endpoint);
        } else if (r.gone) {
          await deletePushSubscription(db, s.endpoint);
        }
      }),
    );
  }

  /* ───────────────────────── HTTP handler bodies ───────────────────── */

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

  private async handleSessionRevoke(
    req: Request,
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

  private async handleBlocksList(
    db: D1Like | null,
    phone: string,
    cors: HeadersInit,
  ): Promise<Response> {
    if (!db) return json({ blocks: [] }, 200, cors);
    const rows = await listBlockedBy(db, phone);
    return json({ blocks: rows }, 200, cors);
  }

  private async handleBlockAdd(
    req: Request,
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

  private async handleStatusUpdate(
    req: Request,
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

  private async handlePushSubscribe(
    req: Request,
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

  private async handlePushUnsubscribe(
    req: Request,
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

  private async handleAttachmentUpload(
    req: Request,
    db: D1Like | null,
    uploader: string,
    cors: HeadersInit,
  ): Promise<Response> {
    const r2 = this.env.MEDIA ?? null;
    if (!r2) {
      return json({ error: "media storage not configured" }, 503, cors);
    }
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return json({ error: "expected multipart/form-data" }, 400, cors);
    }
    const fileEntry = form.get("file");
    // Workers-types FormDataEntryValue is `File | string | null`. Duck-type
    // on ``arrayBuffer`` to filter out string entries without depending on
    // the global ``File``/``Blob`` constructor visibility in workers-types.
    if (
      !fileEntry ||
      typeof fileEntry === "string" ||
      typeof (fileEntry as { arrayBuffer?: unknown }).arrayBuffer !== "function"
    ) {
      return json({ error: "missing file field" }, 400, cors);
    }
    const file = fileEntry as Blob & { name?: string };
    if (file.size > ATTACH_MAX_BYTES) {
      return json(
        { error: `file too large (max ${ATTACH_MAX_BYTES} bytes)` },
        413,
        cors,
      );
    }
    const bytes = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const r2Key = Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("");

    const mime = file.type || "application/octet-stream";
    const name = file.name ?? null;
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

  private async handleAttachmentDownload(
    id: string,
    db: D1Like | null,
    cors: HeadersInit,
  ): Promise<Response> {
    const r2 = this.env.MEDIA ?? null;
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

  private async identifyRequest(
    req: Request,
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
    return url.searchParams.get("phone");
  }

  private async handleVerifyOtp(
    req: Request,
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
        expiresIn: 15 * 60,
        refreshExpiresAt: session.expiresAt,
      },
      200,
      cors,
    );
  }

  private async handleRefresh(
    req: Request,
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

  private async handleLogout(
    req: Request,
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

  /* ───────────────────────── Registry / search / presence ──────────── */

  private async handleRegister(
    env: Extract<Envelope, { kind: "register" }>,
    senderPhone: string | undefined,
  ): Promise<void> {
    if (!senderPhone) return;
    if (env.profile.phone !== senderPhone) return;
    const userId = env.profile.userId.toLowerCase();

    const db = this.env.DB ?? null;
    if (db) {
      const result = await upsertUser(db, {
        phone: env.profile.phone,
        userId: env.profile.userId,
        displayName: env.profile.displayName,
        avatarSeed: env.profile.avatarSeed,
      });
      if (!result.ok && result.conflict) return;
    }

    const claimedBy = await this.ctx.storage.get<string>(uidKey(userId));
    if (claimedBy && claimedBy !== senderPhone) return;
    const existing = await this.ctx.storage.get<SenderProfile>(userKey(senderPhone));
    if (existing && existing.userId.toLowerCase() !== userId) {
      await this.ctx.storage.delete(uidKey(existing.userId.toLowerCase()));
    }
    await this.ctx.storage.put(userKey(senderPhone), env.profile);
    await this.ctx.storage.put(uidKey(userId), senderPhone);
  }

  private async handleSearch(
    env: Extract<Envelope, { kind: "search" }>,
    sender: WebSocket,
  ): Promise<void> {
    const normalized = env.userId.trim().toLowerCase();
    let user: SenderProfile | null = null;

    const db = this.env.DB ?? null;
    if (db && normalized) {
      const row = await findUserByUserId(db, normalized);
      if (row) {
        user = {
          phone: row.phone,
          userId: row.userId,
          displayName: row.displayName,
          avatarSeed: row.avatarSeed,
        };
      }
    }

    if (!user && normalized) {
      const phone = await this.ctx.storage.get<string>(uidKey(normalized));
      if (phone) {
        user = (await this.ctx.storage.get<SenderProfile>(userKey(phone))) ?? null;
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

  private async handlePresenceSubscribe(
    env: Extract<Envelope, { kind: "presenceSubscribe" }>,
    sender: WebSocket,
  ): Promise<void> {
    const attach = (sender.deserializeAttachment() as WsAttachment | null) ?? null;
    if (!attach) return;
    const phones = Array.from(new Set(env.phones));
    const next: WsAttachment = { ...attach, presenceSubs: phones };
    sender.serializeAttachment(next);

    for (const phone of phones) {
      const online = this.ctx.getWebSockets(phoneTag(phone)).length > 0;
      let lastSeen: number | undefined;
      if (!online) {
        lastSeen = (await this.ctx.storage.get<number>(lastSeenKey(phone))) ?? undefined;
      }
      const snapshot: Envelope = { kind: "presence", phone, online, lastSeen };
      try {
        sender.send(JSON.stringify(snapshot));
      } catch {
        return;
      }
    }
  }

  /** Push a presence envelope to every WebSocket that has subscribed to
   *  the phone in question. Iterates every live socket because the
   *  presence-sub list lives in each ws's attachment. */
  private broadcastPresence(env: Extract<Envelope, { kind: "presence" }>): void {
    for (const ws of this.ctx.getWebSockets()) {
      const attach = (ws.deserializeAttachment() as WsAttachment | null) ?? null;
      if (!attach || !attach.presenceSubs.includes(env.phone)) continue;
      try {
        ws.send(JSON.stringify(env));
      } catch {
        // swallow — connection probably about to close
      }
    }
  }
}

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

function randomId(len: number): string {
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < len; i++) out += alphabet[bytes[i]! % alphabet.length];
  return out;
}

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
