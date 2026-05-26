import { describe, expect, it } from "vitest";
import {
  applyDelete,
  applyEdit,
  applyReaction,
  applyReceipt,
  insertMessage,
  listMessagesBetween,
  listRecentMessagesForUser,
  listUndeliveredFor,
  type RepoMessage,
} from "./messages-repo.js";
import type { D1Like, D1PreparedLike } from "./users-repo.js";

/**
 * In-memory mock D1 that supports the message-store query patterns:
 *  - INSERT OR IGNORE INTO messages
 *  - UPDATE messages SET ... WHERE id = ? (edit / delete / reactions)
 *  - UPDATE messages SET delivered_at / read_at WHERE pair + cap (receipts)
 *  - SELECT * FROM messages WHERE ... (recent / between / undelivered)
 *
 * Stores rows in an array keyed by id; queries are linear scans because
 * the dataset in any single test is small.
 */
interface Row {
  id: string;
  from_phone: string;
  to_phone: string;
  text: string;
  created_at: number;
  edited_at: number | null;
  deleted_at: number | null;
  delivered_at: number | null;
  read_at: number | null;
  reply_to_json: string | null;
  forwarded_from_json: string | null;
  reactions_json: string;
  attachments_json: string;
}

function makeMockD1(): D1Like & { _rows: Row[] } {
  const rows: Row[] = [];

  function prepare(query: string): D1PreparedLike {
    let binds: unknown[] = [];
    const stmt: D1PreparedLike = {
      bind(...v) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        // Used by applyReaction to read the existing reactions_json.
        if (query.includes("SELECT reactions_json FROM messages WHERE id =")) {
          const id = String(binds[0]);
          const row = rows.find((r) => r.id === id);
          return row ? ({ reactions_json: row.reactions_json } as T) : null;
        }
        return null;
      },
      async all<T>(): Promise<{ results: T[] } | null> {
        if (query.includes("WHERE from_phone = ? OR to_phone = ?")) {
          // listRecentMessagesForUser
          const [phone, , limit] = binds as [string, string, number];
          const matches = rows
            .filter((r) => r.from_phone === phone || r.to_phone === phone)
            .sort((a, b) => b.created_at - a.created_at)
            .slice(0, limit);
          return { results: matches as unknown as T[] };
        }
        if (query.includes("AND created_at < ?")) {
          // listMessagesBetween
          const [a, b, , , beforeTs, limit] = binds as [
            string,
            string,
            string,
            string,
            number,
            number,
          ];
          const matches = rows
            .filter(
              (r) =>
                ((r.from_phone === a && r.to_phone === b) ||
                  (r.from_phone === b && r.to_phone === a)) &&
                r.created_at < beforeTs,
            )
            .sort((x, y) => y.created_at - x.created_at)
            .slice(0, limit);
          return { results: matches as unknown as T[] };
        }
        if (query.includes("delivered_at IS NULL AND deleted_at IS NULL")) {
          // listUndeliveredFor
          const [phone, limit] = binds as [string, number];
          const matches = rows
            .filter(
              (r) => r.to_phone === phone && r.delivered_at === null && r.deleted_at === null,
            )
            .sort((a, b) => a.created_at - b.created_at)
            .slice(0, limit);
          return { results: matches as unknown as T[] };
        }
        return { results: [] };
      },
      async run() {
        if (query.startsWith("INSERT OR IGNORE INTO messages")) {
          const [
            id,
            from_phone,
            to_phone,
            text,
            created_at,
            reply_to_json,
            forwarded_from_json,
            attachments_json,
          ] = binds as [
            string,
            string,
            string,
            string,
            number,
            string | null,
            string | null,
            string,
          ];
          if (!rows.find((r) => r.id === id)) {
            rows.push({
              id,
              from_phone,
              to_phone,
              text,
              created_at,
              edited_at: null,
              deleted_at: null,
              delivered_at: null,
              read_at: null,
              reply_to_json,
              forwarded_from_json,
              reactions_json: "{}",
              attachments_json,
            });
          }
        } else if (query.includes("SET text = ?, edited_at = ?")) {
          const [text, editedAt, id, from] = binds as [string, number, string, string];
          const row = rows.find((r) => r.id === id);
          if (row && row.from_phone === from && row.deleted_at === null) {
            row.text = text;
            row.edited_at = editedAt;
          }
        } else if (query.includes("SET deleted_at =")) {
          const [deletedAt, id, from] = binds as [number, string, string];
          const row = rows.find((r) => r.id === id);
          if (row && row.from_phone === from) {
            row.deleted_at = deletedAt;
            row.text = "";
            row.reactions_json = "{}";
            row.attachments_json = "[]";
          }
        } else if (query.includes("SET delivered_at = ?") && !query.includes("read_at")) {
          // Pure delivered receipt
          const [ackAt, from, to, upTo] = binds as [number, string, string, number];
          for (const r of rows) {
            if (
              r.from_phone === from &&
              r.to_phone === to &&
              r.created_at <= upTo &&
              r.delivered_at === null
            ) {
              r.delivered_at = ackAt;
            }
          }
        } else if (query.includes("read_at = COALESCE")) {
          const [ackAt1, ackAt2, from, to, upTo] = binds as [
            number,
            number,
            string,
            string,
            number,
          ];
          for (const r of rows) {
            if (
              r.from_phone === from &&
              r.to_phone === to &&
              r.created_at <= upTo &&
              r.read_at === null
            ) {
              r.read_at = ackAt1;
              if (r.delivered_at === null) r.delivered_at = ackAt2;
            }
          }
        } else if (query.includes("SET reactions_json = ? WHERE id =")) {
          const [json, id] = binds as [string, string];
          const row = rows.find((r) => r.id === id);
          if (row) row.reactions_json = json;
        }
        return { success: true };
      },
    };
    return stmt;
  }

  return { prepare, _rows: rows };
}

function mkMsg(over: Partial<RepoMessage> = {}): RepoMessage {
  return {
    id: over.id ?? "m1",
    from: over.from ?? "+91A",
    to: over.to ?? "+91B",
    text: over.text ?? "hi",
    createdAt: over.createdAt ?? 1_000,
    ...over,
  };
}

describe("insertMessage", () => {
  it("inserts a fresh message", async () => {
    const db = makeMockD1();
    const r = await insertMessage(db, mkMsg());
    expect(r).toEqual({ ok: true });
    const all = await listRecentMessagesForUser(db, "+91A");
    expect(all).toHaveLength(1);
    expect(all[0]?.text).toBe("hi");
  });

  it("is idempotent on duplicate id (no double insert)", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-dup", text: "first" }));
    await insertMessage(db, mkMsg({ id: "m-dup", text: "second" }));
    const all = await listRecentMessagesForUser(db, "+91A");
    expect(all).toHaveLength(1);
    expect(all[0]?.text).toBe("first");
  });

  it("persists attachments + reply + forwarded as JSON", async () => {
    const db = makeMockD1();
    await insertMessage(
      db,
      mkMsg({
        id: "m-rich",
        replyTo: { messageId: "p1", text: "parent", fromUserId: "u" },
        forwardedFrom: { fromUserId: "x" },
        attachments: [{ id: "a1", kind: "image", mime: "image/png", size: 10, dataUrl: "d" }],
      }),
    );
    const all = await listRecentMessagesForUser(db, "+91A");
    expect(all[0]?.replyTo).toMatchObject({ messageId: "p1" });
    expect(all[0]?.forwardedFrom).toMatchObject({ fromUserId: "x" });
    expect(all[0]?.attachments).toHaveLength(1);
  });

  it("is a no-op when db is null", async () => {
    expect(await insertMessage(null, mkMsg())).toEqual({ ok: false });
  });
});

describe("applyEdit", () => {
  it("updates text + edited_at on own message", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-e", text: "before" }));
    await applyEdit(db, { messageId: "m-e", from: "+91A", text: "after", editedAt: 2_000 });
    const found = (await listRecentMessagesForUser(db, "+91A"))[0];
    expect(found?.text).toBe("after");
    expect(found?.editedAt).toBe(2_000);
  });

  it("refuses to edit someone else's message (from check)", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-no", text: "from A" }));
    await applyEdit(db, { messageId: "m-no", from: "+91B", text: "hacked", editedAt: 9 });
    expect((await listRecentMessagesForUser(db, "+91A"))[0]?.text).toBe("from A");
  });

  it("refuses to edit a deleted message", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-del", text: "alive" }));
    await applyDelete(db, { messageId: "m-del", from: "+91A", deletedAt: 1_500 });
    await applyEdit(db, { messageId: "m-del", from: "+91A", text: "zombie", editedAt: 2_000 });
    const found = (await listRecentMessagesForUser(db, "+91A"))[0];
    expect(found?.text).toBe("");
    expect(found?.deletedAt).toBe(1_500);
  });
});

describe("applyDelete", () => {
  it("tombstones the message, clears reactions + attachments", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-d", text: "delete me" }));
    await applyDelete(db, { messageId: "m-d", from: "+91A", deletedAt: 2_222 });
    const found = (await listRecentMessagesForUser(db, "+91A"))[0];
    expect(found?.text).toBe("");
    expect(found?.deletedAt).toBe(2_222);
    expect(found?.reactions).toBeUndefined();
  });
});

describe("applyReceipt", () => {
  it("delivered op stamps delivered_at on matching messages, idempotent", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m1", from: "+91A", to: "+91B", createdAt: 100 }));
    await insertMessage(db, mkMsg({ id: "m2", from: "+91A", to: "+91B", createdAt: 200 }));
    await applyReceipt(db, {
      from: "+91B",
      to: "+91A",
      op: "delivered",
      upToCreatedAt: 150,
      ackAt: 5_000,
    });
    const all = await listRecentMessagesForUser(db, "+91A");
    expect(all.find((m) => m.id === "m1")?.deliveredAt).toBe(5_000);
    expect(all.find((m) => m.id === "m2")?.deliveredAt).toBeUndefined();
  });

  it("read op stamps read_at AND delivered_at if delivered was null", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m3", from: "+91A", to: "+91B", createdAt: 300 }));
    await applyReceipt(db, {
      from: "+91B",
      to: "+91A",
      op: "read",
      upToCreatedAt: 999,
      ackAt: 9_000,
    });
    const all = await listRecentMessagesForUser(db, "+91A");
    expect(all[0]?.readAt).toBe(9_000);
    expect(all[0]?.deliveredAt).toBe(9_000);
  });
});

describe("applyReaction", () => {
  it("adds an emoji reactor", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-r" }));
    await applyReaction(db, { messageId: "m-r", reactor: "+91X", emoji: "🎉", op: "add" });
    const found = (await listRecentMessagesForUser(db, "+91A"))[0];
    expect(found?.reactions).toEqual({ "🎉": ["+91X"] });
  });

  it("remove drops the reactor; empty emoji deletes the key", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "m-r2" }));
    await applyReaction(db, { messageId: "m-r2", reactor: "+91X", emoji: "👍", op: "add" });
    await applyReaction(db, { messageId: "m-r2", reactor: "+91X", emoji: "👍", op: "remove" });
    const found = (await listRecentMessagesForUser(db, "+91A"))[0];
    expect(found?.reactions).toBeUndefined();
  });

  it("add on a non-existent message is a no-op", async () => {
    const db = makeMockD1();
    const r = await applyReaction(db, {
      messageId: "ghost",
      reactor: "+91X",
      emoji: "👍",
      op: "add",
    });
    expect(r).toEqual({ ok: false });
  });
});

describe("listMessagesBetween", () => {
  it("returns messages in both directions of a 1:1 pair", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "x1", from: "+A", to: "+B", createdAt: 100 }));
    await insertMessage(db, mkMsg({ id: "x2", from: "+B", to: "+A", createdAt: 200 }));
    await insertMessage(db, mkMsg({ id: "x3", from: "+C", to: "+A", createdAt: 150 }));
    const out = await listMessagesBetween(db, "+A", "+B");
    expect(out.map((m) => m.id).sort()).toEqual(["x1", "x2"]);
  });

  it("paginates with ``before``", async () => {
    const db = makeMockD1();
    for (let i = 0; i < 10; i++) {
      await insertMessage(db, mkMsg({ id: `p${i}`, from: "+A", to: "+B", createdAt: i * 100 }));
    }
    const recent = await listMessagesBetween(db, "+A", "+B", undefined, 3);
    expect(recent).toHaveLength(3);
    const older = await listMessagesBetween(db, "+A", "+B", recent[recent.length - 1]?.createdAt, 3);
    expect(older).toHaveLength(3);
    // No id should appear in both pages.
    const recentIds = new Set(recent.map((m) => m.id));
    expect(older.every((m) => !recentIds.has(m.id))).toBe(true);
  });
});

describe("listUndeliveredFor", () => {
  it("returns messages where delivered_at IS NULL", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "u1", from: "+A", to: "+B", createdAt: 100 }));
    await insertMessage(db, mkMsg({ id: "u2", from: "+A", to: "+B", createdAt: 200 }));
    // Ack just one
    await applyReceipt(db, {
      from: "+B",
      to: "+A",
      op: "delivered",
      upToCreatedAt: 150,
      ackAt: 5_000,
    });
    const undelivered = await listUndeliveredFor(db, "+B");
    expect(undelivered.map((m) => m.id)).toEqual(["u2"]);
  });

  it("excludes deleted messages", async () => {
    const db = makeMockD1();
    await insertMessage(db, mkMsg({ id: "d1", from: "+A", to: "+B", createdAt: 100 }));
    await applyDelete(db, { messageId: "d1", from: "+A", deletedAt: 2_000 });
    expect(await listUndeliveredFor(db, "+B")).toEqual([]);
  });
});
