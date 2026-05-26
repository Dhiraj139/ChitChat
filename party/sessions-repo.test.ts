import { describe, expect, it } from "vitest";
import {
  createSession,
  findActiveSession,
  listSessionsForPhone,
  revokeSession,
  revokeSessionByHashForPhone,
  touchSession,
} from "./sessions-repo.js";
import type { D1Like, D1PreparedLike } from "./users-repo.js";

interface Row {
  refresh_hash: string;
  phone: string;
  device_label: string | null;
  created_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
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
        if (query.includes("SELECT phone FROM sessions WHERE refresh_hash")) {
          const hash = String(binds[0]);
          const row = rows.get(hash);
          return row ? ({ phone: row.phone } as T) : null;
        }
        if (query.includes("SELECT refresh_hash FROM sessions") && query.includes("LIMIT")) {
          const hash = String(binds[0]);
          const row = rows.get(hash);
          return row ? ({ refresh_hash: row.refresh_hash } as T) : null;
        }
        if (query.includes("FROM sessions WHERE refresh_hash =")) {
          const hash = String(binds[0]);
          return (rows.get(hash) as T) ?? null;
        }
        return null;
      },
      async all<T>(): Promise<{ results: T[] } | null> {
        if (query.includes("WHERE phone = ? AND revoked_at IS NULL")) {
          const [phone, now] = binds as [string, number];
          const matches = Array.from(rows.values())
            .filter((r) => r.phone === phone && r.revoked_at === null && r.expires_at > now)
            .sort(
              (a, b) =>
                (b.last_used_at ?? b.created_at) - (a.last_used_at ?? a.created_at),
            );
          return { results: matches as unknown as T[] };
        }
        return { results: Array.from(rows.values()) as unknown as T[] };
      },
      async run() {
        if (query.startsWith("INSERT INTO sessions")) {
          const [hash, phone, label, created, expires, lastUsed] = binds as [
            string,
            string,
            string | null,
            number,
            number,
            number,
          ];
          rows.set(hash, {
            refresh_hash: hash,
            phone,
            device_label: label,
            created_at: created,
            expires_at: expires,
            last_used_at: lastUsed,
            revoked_at: null,
          });
        } else if (query.includes("SET last_used_at")) {
          const [ts, hash] = binds as [number, string];
          const row = rows.get(hash);
          if (row) row.last_used_at = ts;
        } else if (query.includes("SET revoked_at")) {
          const [ts, hash] = binds as [number, string];
          const row = rows.get(hash);
          if (row) row.revoked_at = ts;
        }
        return { success: true };
      },
    };
    return stmt;
  }
  return { prepare, _rows: rows };
}

describe("createSession", () => {
  it("inserts a row with expires_at ~30 days in the future", async () => {
    const db = makeMockD1();
    const before = Date.now();
    const r = await createSession(db, { refreshHash: "hash1", phone: "+91111" });
    expect(r.ok).toBe(true);
    expect(r.expiresAt).toBeGreaterThan(before + 29 * 24 * 60 * 60 * 1000);
  });

  it("stores device_label when provided", async () => {
    const db = makeMockD1();
    await createSession(db, {
      refreshHash: "hash2",
      phone: "+91222",
      deviceLabel: "iPhone — Safari",
    });
    const found = await findActiveSession(db, "hash2");
    expect(found?.deviceLabel).toBe("iPhone — Safari");
  });

  it("is a no-op when db is null", async () => {
    const r = await createSession(null, { refreshHash: "h", phone: "+91" });
    expect(r.ok).toBe(false);
  });
});

describe("findActiveSession", () => {
  it("returns the session when present and live", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "h-live", phone: "+91333" });
    const r = await findActiveSession(db, "h-live");
    expect(r?.phone).toBe("+91333");
  });

  it("returns null for unknown hash", async () => {
    const db = makeMockD1();
    expect(await findActiveSession(db, "nope")).toBeNull();
  });

  it("returns null for a revoked session", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "h-rev", phone: "+91444" });
    await revokeSession(db, "h-rev");
    expect(await findActiveSession(db, "h-rev")).toBeNull();
  });
});

describe("touchSession", () => {
  it("updates last_used_at", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "h-touch", phone: "+91555" });
    const before = (await findActiveSession(db, "h-touch"))?.lastUsedAt;
    await new Promise((r) => setTimeout(r, 10));
    await touchSession(db, "h-touch");
    const after = (await findActiveSession(db, "h-touch"))?.lastUsedAt;
    expect(after).toBeGreaterThan(before ?? 0);
  });

  it("is a no-op when db is null", async () => {
    await expect(touchSession(null, "x")).resolves.toBeUndefined();
  });
});

describe("revokeSession", () => {
  it("returns true on successful revoke", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "h-rev2", phone: "+91666" });
    expect(await revokeSession(db, "h-rev2")).toBe(true);
  });

  it("returns false when the hash doesn't exist", async () => {
    const db = makeMockD1();
    expect(await revokeSession(db, "ghost")).toBe(false);
  });
});

describe("listSessionsForPhone", () => {
  it("returns active sessions newest-first", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "s1", phone: "+91A", deviceLabel: "Chrome" });
    await new Promise((r) => setTimeout(r, 5));
    await createSession(db, { refreshHash: "s2", phone: "+91A", deviceLabel: "iPhone" });
    const list = await listSessionsForPhone(db, "+91A");
    expect(list.map((s) => s.refreshHash)).toEqual(["s2", "s1"]);
  });

  it("excludes revoked sessions", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "live", phone: "+91A" });
    await createSession(db, { refreshHash: "dead", phone: "+91A" });
    await revokeSession(db, "dead");
    const list = await listSessionsForPhone(db, "+91A");
    expect(list.map((s) => s.refreshHash)).toEqual(["live"]);
  });

  it("only returns the asking phone's rows", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "mine", phone: "+91A" });
    await createSession(db, { refreshHash: "theirs", phone: "+91B" });
    expect((await listSessionsForPhone(db, "+91A")).map((s) => s.refreshHash)).toEqual([
      "mine",
    ]);
  });

  it("returns [] when db is null", async () => {
    expect(await listSessionsForPhone(null, "+91A")).toEqual([]);
  });
});

describe("revokeSessionByHashForPhone", () => {
  it("revokes when phone matches the row", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "h", phone: "+91A" });
    expect(await revokeSessionByHashForPhone(db, "+91A", "h")).toBe(true);
    expect(await findActiveSession(db, "h")).toBeNull();
  });

  it("refuses to revoke another phone's session", async () => {
    const db = makeMockD1();
    await createSession(db, { refreshHash: "h", phone: "+91A" });
    expect(await revokeSessionByHashForPhone(db, "+91B", "h")).toBe(false);
    // Row is still live.
    expect((await findActiveSession(db, "h"))?.phone).toBe("+91A");
  });

  it("returns false on unknown hash", async () => {
    const db = makeMockD1();
    expect(await revokeSessionByHashForPhone(db, "+91A", "ghost")).toBe(false);
  });
});
