import { describe, expect, it } from "vitest";
import {
  deletePushSubscription,
  listSubscriptionsForPhone,
  touchPushSubscription,
  upsertPushSubscription,
} from "./push-repo.js";
import type { D1Like, D1PreparedLike } from "./users-repo.js";

interface Row {
  endpoint: string;
  phone: string;
  p256dh: string;
  auth: string;
  ua: string | null;
  created_at: number;
  last_used_at: number | null;
}

function makeMockD1(): D1Like & { _rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  function prepare(query: string): D1PreparedLike {
    let binds: unknown[] = [];
    const stmt: D1PreparedLike = {
      bind(...v) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        return null;
      },
      async all<T>(): Promise<{ results: T[] } | null> {
        if (query.includes("FROM push_subscriptions WHERE phone = ?")) {
          const phone = String(binds[0]);
          const matches = Array.from(rows.values()).filter((r) => r.phone === phone);
          return { results: matches as unknown as T[] };
        }
        return { results: [] };
      },
      async run() {
        if (query.startsWith("INSERT INTO push_subscriptions")) {
          const [endpoint, phone, p256dh, auth, ua, createdAt, lastUsedAt] = binds as [
            string,
            string,
            string,
            string,
            string | null,
            number,
            number,
          ];
          // Mimic ON CONFLICT(endpoint) DO UPDATE.
          rows.set(endpoint, {
            endpoint,
            phone,
            p256dh,
            auth,
            ua,
            created_at: rows.get(endpoint)?.created_at ?? createdAt,
            last_used_at: lastUsedAt,
          });
        } else if (query.startsWith("DELETE FROM push_subscriptions")) {
          rows.delete(String(binds[0]));
        } else if (query.startsWith("UPDATE push_subscriptions SET last_used_at")) {
          const [t, endpoint] = binds as [number, string];
          const row = rows.get(endpoint);
          if (row) row.last_used_at = t;
        }
        return { success: true };
      },
    };
    return stmt;
  }
  return { prepare, _rows: rows };
}

describe("upsertPushSubscription", () => {
  it("inserts a fresh subscription", async () => {
    const db = makeMockD1();
    const r = await upsertPushSubscription(db, {
      endpoint: "https://push.example/abc",
      phone: "+91A",
      p256dh: "pk",
      auth: "sec",
      ua: "Chrome",
    });
    expect(r.ok).toBe(true);
    expect(db._rows.size).toBe(1);
    const row = db._rows.get("https://push.example/abc");
    expect(row?.phone).toBe("+91A");
    expect(row?.ua).toBe("Chrome");
  });

  it("re-uses the row on conflict (same endpoint, possibly new keys)", async () => {
    const db = makeMockD1();
    await upsertPushSubscription(db, {
      endpoint: "https://push.example/dup",
      phone: "+91A",
      p256dh: "pk1",
      auth: "sec1",
    });
    await upsertPushSubscription(db, {
      endpoint: "https://push.example/dup",
      phone: "+91A",
      p256dh: "pk2",
      auth: "sec2",
    });
    expect(db._rows.size).toBe(1);
    const row = db._rows.get("https://push.example/dup");
    expect(row?.p256dh).toBe("pk2");
  });

  it("is a no-op when db is null", async () => {
    expect(
      await upsertPushSubscription(null, {
        endpoint: "https://push.example/x",
        phone: "+91",
        p256dh: "k",
        auth: "a",
      }),
    ).toEqual({ ok: false });
  });
});

describe("listSubscriptionsForPhone", () => {
  it("returns all rows for a phone", async () => {
    const db = makeMockD1();
    await upsertPushSubscription(db, {
      endpoint: "ep1",
      phone: "+91A",
      p256dh: "k1",
      auth: "a1",
    });
    await upsertPushSubscription(db, {
      endpoint: "ep2",
      phone: "+91A",
      p256dh: "k2",
      auth: "a2",
    });
    await upsertPushSubscription(db, {
      endpoint: "ep3",
      phone: "+91B",
      p256dh: "k3",
      auth: "a3",
    });
    const rows = await listSubscriptionsForPhone(db, "+91A");
    expect(rows.map((r) => r.endpoint).sort()).toEqual(["ep1", "ep2"]);
  });

  it("returns [] for an unknown phone", async () => {
    const db = makeMockD1();
    expect(await listSubscriptionsForPhone(db, "ghost")).toEqual([]);
  });

  it("returns [] when db is null", async () => {
    expect(await listSubscriptionsForPhone(null, "anything")).toEqual([]);
  });
});

describe("deletePushSubscription", () => {
  it("removes a row by endpoint", async () => {
    const db = makeMockD1();
    await upsertPushSubscription(db, {
      endpoint: "to-delete",
      phone: "+91A",
      p256dh: "k",
      auth: "a",
    });
    await deletePushSubscription(db, "to-delete");
    expect(db._rows.has("to-delete")).toBe(false);
  });

  it("is a no-op when the endpoint doesn't exist", async () => {
    const db = makeMockD1();
    await deletePushSubscription(db, "ghost");
    expect(db._rows.size).toBe(0);
  });

  it("is a no-op when db is null", async () => {
    await deletePushSubscription(null, "anything");
  });
});

describe("touchPushSubscription", () => {
  it("bumps last_used_at on the matching row", async () => {
    const db = makeMockD1();
    await upsertPushSubscription(db, {
      endpoint: "tap",
      phone: "+91A",
      p256dh: "k",
      auth: "a",
    });
    const before = db._rows.get("tap")?.last_used_at ?? 0;
    await new Promise((r) => setTimeout(r, 5));
    await touchPushSubscription(db, "tap");
    const after = db._rows.get("tap")?.last_used_at ?? 0;
    expect(after).toBeGreaterThanOrEqual(before);
  });

  it("is a no-op when db is null", async () => {
    await touchPushSubscription(null, "anything");
  });
});
