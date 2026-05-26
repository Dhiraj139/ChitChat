import { describe, expect, it } from "vitest";
import {
  ATTACH_MAX_BYTES,
  AttachmentTooLargeError,
  fileToAttachment,
  formatBytes,
} from "./attachments.js";

/** Build a synthetic File in jsdom from a UTF-8 string. */
function makeFile(text: string, name: string, type: string): File {
  return new File([text], name, { type });
}

describe("formatBytes", () => {
  it("renders bytes, KB, MB at the right thresholds", () => {
    expect(formatBytes(500)).toBe("500 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});

describe("fileToAttachment", () => {
  it("converts a small text file to a data URL attachment", async () => {
    const f = makeFile("hello", "note.txt", "text/plain");
    const a = await fileToAttachment(f);
    expect(a.kind).toBe("file");
    expect(a.name).toBe("note.txt");
    expect(a.mime).toBe("text/plain");
    expect(a.dataUrl?.startsWith("data:")).toBe(true);
    expect(a.size).toBe(5);
  });

  it("flags image MIME as image kind", async () => {
    const f = makeFile("fake-png-bytes", "shot.png", "image/png");
    const a = await fileToAttachment(f);
    expect(a.kind).toBe("image");
  });

  it("throws AttachmentTooLargeError above the cap", async () => {
    // Build a file that *reports* a huge size without actually allocating
    // the bytes — jsdom honours the size argument.
    const bigPayload = "x".repeat(ATTACH_MAX_BYTES + 1);
    const f = makeFile(bigPayload, "huge.txt", "text/plain");
    await expect(fileToAttachment(f)).rejects.toBeInstanceOf(AttachmentTooLargeError);
  });
});
