import { describe, expect, it } from "vitest";
import {
  avatarColors,
  formatPhone,
  formatRelativeTime,
  groupBubbles,
  initialsOf,
  normalizePhone,
} from "./utils.js";

describe("normalizePhone", () => {
  it("keeps the leading + and strips formatting", () => {
    expect(normalizePhone("+91 98765 43210")).toBe("+919876543210");
    expect(normalizePhone("+91-98765-43210")).toBe("+919876543210");
  });

  it("drops a missing + and returns digits only", () => {
    expect(normalizePhone("(987) 654-3210")).toBe("9876543210");
  });

  it("trims whitespace", () => {
    expect(normalizePhone("  +44  ")).toBe("+44");
  });
});

describe("formatPhone", () => {
  it("groups digits 3-3-4 when no country code", () => {
    expect(formatPhone("9876543210")).toBe("987 654 3210");
  });

  it("emits +<cc> <rest> for plus-prefixed numbers", () => {
    expect(formatPhone("+919876543210")).toBe("+91 9876543210");
  });
});

describe("avatarColors", () => {
  it("returns deterministic colors for the same seed", () => {
    expect(avatarColors("alice")).toEqual(avatarColors("alice"));
  });

  it("returns different hues for different seeds", () => {
    const a = avatarColors("alice");
    const b = avatarColors("bob");
    expect(a.from).not.toBe(b.from);
  });
});

describe("initialsOf", () => {
  it("returns up to two initials uppercased", () => {
    expect(initialsOf("Riya Sharma")).toBe("RS");
    expect(initialsOf("Sam")).toBe("S");
  });

  it("returns ? for empty / whitespace input", () => {
    expect(initialsOf("")).toBe("?");
    expect(initialsOf("   ")).toBe("?");
  });
});

describe("groupBubbles", () => {
  it("groups consecutive same-sender messages within 5 minutes", () => {
    const base = 1_000_000;
    const out = groupBubbles([
      { from: "a", createdAt: base },
      { from: "a", createdAt: base + 60_000 },
      { from: "b", createdAt: base + 120_000 },
      { from: "b", createdAt: base + 180_000 },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toHaveLength(2);
    expect(out[1]).toHaveLength(2);
  });

  it("starts a new group on sender change", () => {
    const out = groupBubbles([
      { from: "a", createdAt: 0 },
      { from: "b", createdAt: 1000 },
    ]);
    expect(out).toHaveLength(2);
  });

  it("starts a new group when gap exceeds 5 minutes", () => {
    const SIX_MIN = 6 * 60 * 1000;
    const out = groupBubbles([
      { from: "a", createdAt: 0 },
      { from: "a", createdAt: SIX_MIN },
    ]);
    expect(out).toHaveLength(2);
  });
});

describe("formatRelativeTime", () => {
  it("returns 'just now' for nullish / recent timestamps", () => {
    expect(formatRelativeTime(null)).toBe("just now");
    expect(formatRelativeTime(undefined)).toBe("just now");
    expect(formatRelativeTime(Date.now() - 5_000)).toBe("just now");
  });

  it("formats minutes / hours / days within the last week", () => {
    const now = Date.now();
    expect(formatRelativeTime(now - 2 * 60_000)).toBe("2 mins ago");
    expect(formatRelativeTime(now - 1 * 60_000)).toBe("1 min ago");
    expect(formatRelativeTime(now - 3 * 60 * 60_000)).toBe("3 hours ago");
    expect(formatRelativeTime(now - 2 * 24 * 60 * 60_000)).toBe("2 days ago");
  });

  it("falls back to a date string after 7 days", () => {
    const old = Date.now() - 30 * 24 * 60 * 60_000;
    // Locale-dependent date string — just assert it's not one of the
    // relative variants.
    const out = formatRelativeTime(old);
    expect(out).not.toMatch(/just now|ago/);
  });
});
