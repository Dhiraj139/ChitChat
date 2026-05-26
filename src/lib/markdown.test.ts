import { describe, expect, it } from "vitest";
import { renderInlineMarkdown } from "./markdown.js";

/**
 * Pure-function tests for the inline markdown renderer. Each case
 * documents both the supported transformation AND the safety contract
 * (HTML escaping before tag injection).
 */
describe("renderInlineMarkdown", () => {
  it("passes plain text through after escaping", () => {
    expect(renderInlineMarkdown("hello")).toBe("hello");
  });

  it("escapes HTML special characters", () => {
    const out = renderInlineMarkdown("<script>alert('x')</script>");
    expect(out).toContain("&lt;script&gt;");
    expect(out).toContain("&#39;");
    // No literal angle brackets from user input.
    expect(out).not.toContain("<script>");
  });

  it("renders **bold**", () => {
    expect(renderInlineMarkdown("hello **world**")).toBe(
      "hello <strong>world</strong>",
    );
  });

  it("renders *italic* but not inside ** ", () => {
    expect(renderInlineMarkdown("a *b* c")).toBe("a <em>b</em> c");
    // ``**word**`` should stay bold, not collapse to italic.
    expect(renderInlineMarkdown("**bold**")).toBe("<strong>bold</strong>");
  });

  it("renders inline `code`", () => {
    expect(renderInlineMarkdown("see `npm run dev`")).toBe(
      "see <code>npm run dev</code>",
    );
  });

  it("converts http/https URLs to safe anchors", () => {
    const out = renderInlineMarkdown("visit https://example.com today");
    expect(out).toContain('<a href="https://example.com"');
    expect(out).toContain('target="_blank"');
    expect(out).toContain('rel="noopener noreferrer"');
  });

  it("does NOT convert non-http schemes (no javascript: bypass)", () => {
    // The escape pass turns the colon into nothing dangerous, and the
    // URL regex only matches http/https prefixes.
    const out = renderInlineMarkdown("javascript:alert(1)");
    expect(out).not.toContain("<a href");
    expect(out).toBe("javascript:alert(1)");
  });

  it("composes bold + code + link on one line", () => {
    const out = renderInlineMarkdown(
      "**important** — see `README.md` at https://example.com",
    );
    expect(out).toContain("<strong>important</strong>");
    expect(out).toContain("<code>README.md</code>");
    expect(out).toContain('<a href="https://example.com"');
  });

  it("preserves newlines verbatim (parent CSS handles wrapping)", () => {
    expect(renderInlineMarkdown("line one\nline two")).toBe("line one\nline two");
  });
});
