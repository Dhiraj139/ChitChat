import { describe, expect, it } from "vitest";
import {
  attachAttachmentToMessage,
  deleteOrphanedAttachments,
  findAttachment,
  insertAttachment,
} from "./attachments-repo.js";
import type { D1Like, D1PreparedLike } from "./users-repo.js";

interface Row {
  id: string;
  uploader: string;
  message_id: string | null;
  kind: string;
  name: string | null;
  mime: string;
  size_bytes: number;
  r2_key: string;
  width: number | null;
  height: number | null;
  created_at: number;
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
        if (query.includes("FROM attachments WHERE id =")) {
          const id = String(binds[0]);
          return (rows.get(id) as T) ?? null;
        }
        return null;
      },
      async all<T>(): Promise<{ results: T[] } | null> {
        if (query.includes("WHERE message_id IS NULL AND created_at <")) {
          const cutoff = Number(binds[0]);
          const matches = Array.from(rows.values())
            .filter((r) => r.message_id === null && r.created_at < cutoff)
            .map((r) => ({ r2_key: r.r2_key }));
          return { results: matches as unknown as T[] };
        }
        return { results: [] };
      },
      async run() {
        if (query.startsWith("INSERT INTO attachments")) {
          const [
            id,
            uploader,
            kind,
            name,
            mime,
            size,
            r2Key,
            width,
            height,
            createdAt,
          ] = binds as [
            string,
            string,
            string,
            string | null,
            string,
            number,
            string,
            number | null,
            number | null,
            number,
          ];
          rows.set(id, {
            id,
            uploader,
            message_id: null,
            kind,
            name,
            mime,
            size_bytes: size,
            r2_key: r2Key,
            width,
            height,
            created_at: createdAt,
          });
        } else if (query.startsWith("UPDATE attachments SET message_id")) {
          const [msgId, attId] = binds as [string, string, string];
          const row = rows.get(attId);
          if (row && (row.message_id === null || row.message_id === msgId)) {
            row.message_id = msgId;
          }
        } else if (query.startsWith("DELETE FROM attachments")) {
          const cutoff = Number(binds[0]);
          for (const [id, r] of rows) {
            if (r.message_id === null && r.created_at < cutoff) {
              rows.delete(id);
            }
          }
        }
        return { success: true };
      },
    };
    return stmt;
  }
  return { prepare, _rows: rows };
}

describe("insertAttachment", () => {
  it("inserts an image with dimensions", async () => {
    const db = makeMockD1();
    const r = await insertAttachment(db, {
      id: "a1",
      uploader: "+91A",
      kind: "image",
      name: "shot.png",
      mime: "image/png",
      sizeBytes: 12345,
      r2Key: "sha256hex",
      width: 800,
      height: 600,
    });
    expect(r.ok).toBe(true);
    const found = await findAttachment(db, "a1");
    expect(found?.kind).toBe("image");
    expect(found?.width).toBe(800);
    expect(found?.messageId).toBeNull();
  });

  it("inserts a file without dimensions", async () => {
    const db = makeMockD1();
    await insertAttachment(db, {
      id: "a2",
      uploader: "+91B",
      kind: "file",
      name: "report.pdf",
      mime: "application/pdf",
      sizeBytes: 200,
      r2Key: "k2",
    });
    const found = await findAttachment(db, "a2");
    expect(found?.kind).toBe("file");
    expect(found?.width).toBeNull();
  });

  it("is a no-op when db is null", async () => {
    expect(
      await insertAttachment(null, {
        id: "x",
        uploader: "+91",
        kind: "file",
        mime: "x",
        sizeBytes: 0,
        r2Key: "k",
      }),
    ).toEqual({ ok: false });
  });
});

describe("findAttachment", () => {
  it("returns null for missing id", async () => {
    const db = makeMockD1();
    expect(await findAttachment(db, "ghost")).toBeNull();
  });

  it("returns null when db is null", async () => {
    expect(await findAttachment(null, "anything")).toBeNull();
  });
});

describe("attachAttachmentToMessage", () => {
  it("links message_id to a freshly-uploaded attachment", async () => {
    const db = makeMockD1();
    await insertAttachment(db, {
      id: "att1",
      uploader: "+91A",
      kind: "image",
      mime: "image/png",
      sizeBytes: 10,
      r2Key: "k",
    });
    await attachAttachmentToMessage(db, "att1", "msg-99");
    expect((await findAttachment(db, "att1"))?.messageId).toBe("msg-99");
  });

  it("idempotent — same messageId twice is a no-op", async () => {
    const db = makeMockD1();
    await insertAttachment(db, {
      id: "att2",
      uploader: "+91A",
      kind: "file",
      mime: "text/plain",
      sizeBytes: 5,
      r2Key: "k2",
    });
    await attachAttachmentToMessage(db, "att2", "msg-1");
    await attachAttachmentToMessage(db, "att2", "msg-1");
    expect((await findAttachment(db, "att2"))?.messageId).toBe("msg-1");
  });

  it("refuses to overwrite a different message id", async () => {
    const db = makeMockD1();
    await insertAttachment(db, {
      id: "att3",
      uploader: "+91A",
      kind: "file",
      mime: "text/plain",
      sizeBytes: 5,
      r2Key: "k3",
    });
    await attachAttachmentToMessage(db, "att3", "msg-A");
    await attachAttachmentToMessage(db, "att3", "msg-B");
    // Should still point at the first message.
    expect((await findAttachment(db, "att3"))?.messageId).toBe("msg-A");
  });
});

describe("deleteOrphanedAttachments", () => {
  it("returns r2 keys of orphaned rows and removes them", async () => {
    const db = makeMockD1();
    const past = Date.now() - 1000 * 60 * 60 * 2; // 2 hours ago
    // Force insert with backdated created_at by reaching into the mock.
    const row: Row = {
      id: "old",
      uploader: "+91A",
      message_id: null,
      kind: "image",
      name: null,
      mime: "image/png",
      size_bytes: 1,
      r2_key: "old-key",
      width: null,
      height: null,
      created_at: past,
    };
    db._rows.set("old", row);

    await insertAttachment(db, {
      id: "new",
      uploader: "+91A",
      kind: "image",
      mime: "image/png",
      sizeBytes: 1,
      r2Key: "new-key",
    });

    const result = await deleteOrphanedAttachments(db, 60 * 60 * 1000);
    expect(result.rowsDeleted).toBe(1);
    expect(result.r2KeysFreed).toEqual(["old-key"]);
    // ``new`` row stays
    expect(await findAttachment(db, "new")).not.toBeNull();
  });

  it("skips rows that have a message_id", async () => {
    const db = makeMockD1();
    const past = Date.now() - 1000 * 60 * 60 * 2;
    db._rows.set("linked", {
      id: "linked",
      uploader: "+91A",
      message_id: "m1",
      kind: "image",
      name: null,
      mime: "image/png",
      size_bytes: 1,
      r2_key: "k",
      width: null,
      height: null,
      created_at: past,
    });
    const r = await deleteOrphanedAttachments(db, 60 * 60 * 1000);
    expect(r.rowsDeleted).toBe(0);
  });

  it("is a no-op when db is null", async () => {
    expect(await deleteOrphanedAttachments(null)).toEqual({
      rowsDeleted: 0,
      r2KeysFreed: [],
    });
  });
});
