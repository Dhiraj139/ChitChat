import { describe, expect, it } from "vitest";
import {
  addBlock,
  isBlockedEither,
  listBlockedBy,
  removeBlock,
} from "./blocks-repo.js";
import type { D1Like, D1PreparedLike } from "./users-repo.js";

interface Row {
  blocker: string;
  blocked: string;
  created_at: number;
}

function makeMockD1(): D1Like & { _rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  function key(blocker: string, blocked: string) {
    return `${blocker}::${blocked}`;
  }
  function prepare(query: string): D1PreparedLike {
    let binds: unknown[] = [];
    const stmt: D1PreparedLike = {
      bind(...v) {
        binds = v;
        return stmt;
      },
      async first<T>(): Promise<T | null> {
        if (query.includes("SELECT 1 AS hit FROM blocks")) {
          const [a, b, b2, a2] = binds as [string, string, string, string];
          if (rows.has(key(a, b)) || rows.has(key(b2, a2))) {
            return { hit: 1 } as unknown as T;
          }
          return null;
        }
        return null;
      },
      async all<T>(): Promise<{ results: T[] } | null> {
        if (query.includes("FROM blocks WHERE blocker = ?")) {
          const blocker = String(binds[0]);
          const matches = Array.from(rows.values())
            .filter((r) => r.blocker === blocker)
            .sort((a, c) => c.created_at - a.created_at);
          return { results: matches as unknown as T[] };
        }
        return { results: [] };
      },
      async run() {
        if (query.startsWith("INSERT INTO blocks")) {
          const [blocker, blocked, createdAt] = binds as [string, string, number];
          const k = key(blocker, blocked);
          if (!rows.has(k)) {
            rows.set(k, { blocker, blocked, created_at: createdAt });
          }
        } else if (query.startsWith("DELETE FROM blocks")) {
          const [blocker, blocked] = binds as [string, string];
          rows.delete(key(blocker, blocked));
        }
        return { success: true };
      },
    };
    return stmt;
  }
  return { prepare, _rows: rows };
}

describe("addBlock", () => {
  it("adds a (blocker, blocked) pair", async () => {
    const db = makeMockD1();
    const r = await addBlock(db, "+91A", "+91B");
    expect(r).toEqual({ ok: true });
    expect(db._rows.size).toBe(1);
  });

  it("is idempotent on the same pair", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    await addBlock(db, "+91A", "+91B");
    expect(db._rows.size).toBe(1);
  });

  it("refuses to block yourself", async () => {
    const db = makeMockD1();
    const r = await addBlock(db, "+91A", "+91A");
    expect(r).toEqual({ ok: false });
    expect(db._rows.size).toBe(0);
  });

  it("treats A→B and B→A as separate rows", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    await addBlock(db, "+91B", "+91A");
    expect(db._rows.size).toBe(2);
  });

  it("is a no-op when db is null", async () => {
    expect(await addBlock(null, "+91A", "+91B")).toEqual({ ok: false });
  });
});

describe("removeBlock", () => {
  it("removes the matching row", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    await removeBlock(db, "+91A", "+91B");
    expect(db._rows.size).toBe(0);
  });

  it("only removes the matching direction", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    await addBlock(db, "+91B", "+91A");
    await removeBlock(db, "+91A", "+91B");
    expect(db._rows.size).toBe(1);
  });

  it("is a no-op on a non-existent block", async () => {
    const db = makeMockD1();
    await expect(removeBlock(db, "+91A", "+91B")).resolves.toBeUndefined();
  });

  it("is a no-op when db is null", async () => {
    await expect(removeBlock(null, "+91A", "+91B")).resolves.toBeUndefined();
  });
});

describe("listBlockedBy", () => {
  it("returns rows ordered newest-first", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    await new Promise((r) => setTimeout(r, 5));
    await addBlock(db, "+91A", "+91C");
    const rows = await listBlockedBy(db, "+91A");
    expect(rows.map((r) => r.blocked)).toEqual(["+91C", "+91B"]);
  });

  it("only returns rows for the asking blocker", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    await addBlock(db, "+91X", "+91Y");
    const rows = await listBlockedBy(db, "+91A");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.blocked).toBe("+91B");
  });

  it("returns [] when db is null", async () => {
    expect(await listBlockedBy(null, "+91A")).toEqual([]);
  });
});

describe("isBlockedEither", () => {
  it("returns true when A blocked B", async () => {
    const db = makeMockD1();
    await addBlock(db, "+91A", "+91B");
    expect(await isBlockedEither(db, "+91A", "+91B")).toBe(true);
    // Symmetric direction also blocked.
    expect(await isBlockedEither(db, "+91B", "+91A")).toBe(true);
  });

  it("returns false when no block exists", async () => {
    const db = makeMockD1();
    expect(await isBlockedEither(db, "+91A", "+91B")).toBe(false);
  });

  it("returns false for self-pairs and empty inputs", async () => {
    const db = makeMockD1();
    expect(await isBlockedEither(db, "+91A", "+91A")).toBe(false);
    expect(await isBlockedEither(db, "", "+91A")).toBe(false);
    expect(await isBlockedEither(db, "+91A", "")).toBe(false);
  });

  it("returns false when db is null", async () => {
    expect(await isBlockedEither(null, "+91A", "+91B")).toBe(false);
  });
});
