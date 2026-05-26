import { describe, expect, it } from "vitest";
import {
  type D1Like,
  type D1PreparedLike,
  findUserByPhone,
  findUserByUserId,
  stampLastSeen,
  updateUserStatus,
  STATUS_MAX_CHARS,
  upsertUser,
} from "./users-repo.js";

/**
 * In-memory mock that matches a SUBSET of the D1 API — enough for
 * the queries the repo emits. Keeps a single ``users`` table as a Map
 * keyed by phone, plus a parallel lookup by user_id.
 */
function makeMockD1(): D1Like & { dump: () => Record<string, unknown> } {
  const rows = new Map<string, Record<string, unknown>>();

  function prepare(query: string): D1PreparedLike {
    let binds: unknown[] = [];
    const stmt: D1PreparedLike = {
      bind(...v) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        if (query.includes("WHERE user_id =")) {
          const userId = String(binds[0]);
          for (const row of rows.values()) {
            if (row.user_id === userId) return row as T;
          }
          return null;
        }
        if (query.includes("WHERE phone =")) {
          const phone = String(binds[0]);
          return (rows.get(phone) as T) ?? null;
        }
        return null;
      },
      async run() {
        if (query.startsWith("INSERT INTO users")) {
          const [phone, user_id, display_name, avatar_seed, created_at, updated_at] = binds as [
            string,
            string,
            string,
            string,
            number,
            number,
          ];
          const existing = rows.get(phone);
          rows.set(phone, {
            ...(existing ?? {}),
            phone,
            user_id,
            display_name,
            avatar_seed,
            // ON CONFLICT preserves created_at — match real D1 behavior
            created_at: existing?.created_at ?? created_at,
            updated_at,
          });
        }
        if (query.startsWith("UPDATE users SET last_seen_at")) {
          const [ts, phone] = binds as [number, string];
          const row = rows.get(phone);
          if (row) rows.set(phone, { ...row, last_seen_at: ts });
        }
        if (query.startsWith("UPDATE users SET status")) {
          const [status, status_updated_at, phone] = binds as [
            string | null,
            number,
            string,
          ];
          const row = rows.get(phone);
          if (row) rows.set(phone, { ...row, status, status_updated_at });
        }
        return { success: true };
      },
      async all() {
        // Users-repo tests don't actually call ``all``; only included
        // to satisfy the D1PreparedLike contract.
        return { results: Array.from(rows.values()) };
      },
    };
    return stmt;
  }

  return {
    prepare,
    dump: () => Object.fromEntries(rows.entries()),
  };
}

describe("upsertUser", () => {
  it("inserts a fresh user", async () => {
    const db = makeMockD1();
    const r = await upsertUser(db, {
      phone: "+91111",
      userId: "alice",
      displayName: "Alice",
      avatarSeed: "s1",
    });
    expect(r).toEqual({ ok: true });
    const found = await findUserByUserId(db, "alice");
    expect(found?.displayName).toBe("Alice");
  });

  it("lowercases the userId on insert", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91222",
      userId: "BobSmith",
      displayName: "Bob",
      avatarSeed: "s2",
    });
    // Stored lower-cased; lookup by either case works.
    expect((await findUserByUserId(db, "bobsmith"))?.userId).toBe("bobsmith");
    expect((await findUserByUserId(db, "BOBSMITH"))?.userId).toBe("bobsmith");
  });

  it("upserts the same phone idempotently (no duplicate row)", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91333",
      userId: "carol",
      displayName: "Carol",
      avatarSeed: "s3",
    });
    await upsertUser(db, {
      phone: "+91333",
      userId: "carol",
      displayName: "Carol Renamed",
      avatarSeed: "s3",
    });
    const found = await findUserByUserId(db, "carol");
    expect(found?.displayName).toBe("Carol Renamed");
    // Only one row should exist for this phone.
    expect(Object.keys(db.dump())).toHaveLength(1);
  });

  it("refuses to take a userId already claimed by a different phone", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91444",
      userId: "shared",
      displayName: "First",
      avatarSeed: "s4",
    });
    const r = await upsertUser(db, {
      phone: "+91555",
      userId: "shared",
      displayName: "Second",
      avatarSeed: "s5",
    });
    expect(r).toEqual({ ok: false, conflict: true });
    // Original claim is intact.
    const found = await findUserByUserId(db, "shared");
    expect(found?.phone).toBe("+91444");
  });

  it("is a no-op when db is null", async () => {
    const r = await upsertUser(null, {
      phone: "+91666",
      userId: "void",
      displayName: "Void",
      avatarSeed: "s6",
    });
    expect(r).toEqual({ ok: false });
  });
});

describe("findUserByUserId", () => {
  it("returns null when db is null", async () => {
    expect(await findUserByUserId(null, "anything")).toBeNull();
  });

  it("returns null on empty / whitespace query", async () => {
    const db = makeMockD1();
    expect(await findUserByUserId(db, "")).toBeNull();
    expect(await findUserByUserId(db, "   ")).toBeNull();
  });
});

describe("stampLastSeen", () => {
  it("updates the row's last_seen_at", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91777",
      userId: "dora",
      displayName: "Dora",
      avatarSeed: "s7",
    });
    const before = Date.now();
    await stampLastSeen(db, "+91777");
    const row = db.dump()["+91777"] as { last_seen_at?: number };
    expect(typeof row.last_seen_at).toBe("number");
    expect(row.last_seen_at!).toBeGreaterThanOrEqual(before);
  });

  it("is a no-op when db is null", async () => {
    await expect(stampLastSeen(null, "+91777")).resolves.toBeUndefined();
  });
});

describe("findUserByPhone", () => {
  it("returns the row including status fields", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91A",
      userId: "ash",
      displayName: "Ash",
      avatarSeed: "sa",
    });
    await updateUserStatus(db, "+91A", "🌴 vacationing");
    const u = await findUserByPhone(db, "+91A");
    expect(u?.displayName).toBe("Ash");
    expect(u?.status).toBe("🌴 vacationing");
    expect(typeof u?.statusUpdatedAt).toBe("number");
  });

  it("returns null for an unknown phone", async () => {
    const db = makeMockD1();
    expect(await findUserByPhone(db, "ghost")).toBeNull();
  });

  it("returns null when db is null", async () => {
    expect(await findUserByPhone(null, "anything")).toBeNull();
  });
});

describe("updateUserStatus", () => {
  it("sets a status string", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91B",
      userId: "bea",
      displayName: "Bea",
      avatarSeed: "sb",
    });
    const r = await updateUserStatus(db, "+91B", "hello");
    expect(r).toEqual({ ok: true, status: "hello" });
    expect((await findUserByPhone(db, "+91B"))?.status).toBe("hello");
  });

  it("trims and clamps long input", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91C",
      userId: "cy",
      displayName: "Cy",
      avatarSeed: "sc",
    });
    const overlong = `   ${"x".repeat(STATUS_MAX_CHARS + 50)}   `;
    const r = await updateUserStatus(db, "+91C", overlong);
    expect(r.ok).toBe(true);
    expect(r.status?.length).toBe(STATUS_MAX_CHARS);
  });

  it("clears the status when given empty / whitespace", async () => {
    const db = makeMockD1();
    await upsertUser(db, {
      phone: "+91D",
      userId: "dee",
      displayName: "Dee",
      avatarSeed: "sd",
    });
    await updateUserStatus(db, "+91D", "set first");
    const r = await updateUserStatus(db, "+91D", "   ");
    expect(r).toEqual({ ok: true, status: null });
    expect((await findUserByPhone(db, "+91D"))?.status).toBeNull();
  });

  it("is a no-op when db is null", async () => {
    const r = await updateUserStatus(null, "+91", "hi");
    expect(r).toEqual({ ok: false, status: null });
  });
});
