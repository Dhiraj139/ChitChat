/**
 * Inline-only markdown → safe HTML.
 *
 * Supports four shapes, each scoped to a single line:
 *  - ``**bold**``      → <strong>bold</strong>
 *  - ``*italic*``      → <em>italic</em>
 *  - ```code```        → <code>code</code>
 *  - URL                → <a href="…">…</a>  (http/https only)
 *
 * Everything else (including `~strike~`, lists, headers, line breaks) is
 * passed through as plain text — the bubble's CSS already handles
 * ``white-space: pre-wrap``, so newlines from the textarea render
 * correctly without explicit ``<br>``.
 *
 * Safety: the input is HTML-escaped FIRST. Only the four markdown shapes
 * above are then re-introduced as tags, and only via fixed-shape regex
 * replacements — there's no nested-tag parsing, no attribute injection,
 * no class/style injection.
 */

const URL_RE = /\bhttps?:\/\/[^\s<]+[^\s<.,)\]]/g;

export function renderInlineMarkdown(input: string): string {
  // 1. Escape HTML.
  let out = input
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

  // 2. Code (greedy non-newline). Match before bold/italic so backticks
  //    inside code don't accidentally pair with asterisks elsewhere.
  out = out.replace(/`([^`\n]+)`/g, (_m, body: string) => `<code>${body}</code>`);

  // 3. Bold (** **) before italic (* *) so a ** isn't consumed by a single *.
  out = out.replace(/\*\*([^*\n]+)\*\*/g, (_m, body: string) => `<strong>${body}</strong>`);
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, (_m, body: string) => `<em>${body}</em>`);

  // 4. URLs. We're scanning the post-escape string, so ``href`` content
  //    only contains http(s) chars that the escape pass left alone —
  //    no quote-injection vector.
  out = out.replace(
    URL_RE,
    (m) =>
      `<a href="${m}" target="_blank" rel="noopener noreferrer" class="underline decoration-from-font underline-offset-2">${m}</a>`,
  );

  return out;
}
