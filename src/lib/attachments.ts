/**
 * Attachment helpers — File / Blob → ``Attachment`` envelope payload.
 *
 * Phase 4: ``uploadAttachment`` POSTs to the PartyKit Worker which
 * stores bytes in R2 and returns a wire-shape ``Attachment`` with
 * ``url`` pointing at the streaming proxy. The composer chip gets a
 * local blob-URL ``dataUrl`` for instant preview while uploading —
 * ``useChats.sendMessage`` strips that field before broadcasting so it
 * never rides the WebSocket.
 *
 * The legacy ``fileToAttachment`` (inline data URL) is kept for the
 * Phase 1-3 tests and as a fallback in environments where the Worker
 * upload route isn't reachable. Removed in Phase 7 cleanup.
 */

import { nanoid } from "nanoid";
import { useAuth } from "../hooks/useAuth.js";
import type { Attachment } from "../types.js";

/** Hard cap per file. Mirrors the server's ``ATTACH_MAX_BYTES`` in
 *  ``party/server.ts`` — keep these two in sync. 10 MB is the
 *  practical ceiling for a multipart body the Worker can handle on the
 *  Cloudflare free tier without hitting CPU time limits. */
export const ATTACH_MAX_BYTES = 10 * 1024 * 1024;

/** PartyKit host — duplicated here rather than imported from realtime
 *  to avoid a circular dep on the auth + realtime modules. */
const PARTY_HOST =
  (import.meta.env.VITE_PARTY_HOST as string | undefined) ?? "127.0.0.1:1999";

function uploadEndpoint(): string {
  const scheme =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "https"
      : "http";
  return `${scheme}://${PARTY_HOST}/parties/main/main/api/attachments`;
}

export class AttachmentTooLargeError extends Error {
  constructor(
    readonly size: number,
    readonly limit: number,
  ) {
    super(
      `File is ${(size / (1024 * 1024)).toFixed(1)} MB — limit is ${(
        limit /
        (1024 * 1024)
      ).toFixed(1)} MB.`,
    );
    this.name = "AttachmentTooLargeError";
  }
}

/** Resolve a (possibly relative) attachment URL against the PartyKit
 *  host. Absolute URLs pass through unchanged so a future "CDN in front
 *  of R2" can serve absolute https URLs without touching this code. */
export function resolveAttachmentUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const scheme =
    typeof window !== "undefined" && window.location.protocol === "https:"
      ? "https"
      : "http";
  const path = url.startsWith("/") ? url : `/${url}`;
  return `${scheme}://${PARTY_HOST}${path}`;
}

/**
 * Upload a File to the Worker's R2-backed attachment store and return
 * the wire-shape ``Attachment``. The returned object carries a
 * transient ``dataUrl`` (a local blob URL) so the composer chip can
 * show an instant thumbnail; ``useChats.sendMessage`` strips it before
 * broadcasting.
 *
 * Throws:
 *  - ``AttachmentTooLargeError`` for files over ``ATTACH_MAX_BYTES``
 *  - ``Error`` with a user-readable message for 401/503/network errors
 */
export async function uploadAttachment(file: File): Promise<Attachment> {
  if (file.size > ATTACH_MAX_BYTES) {
    throw new AttachmentTooLargeError(file.size, ATTACH_MAX_BYTES);
  }

  const form = new FormData();
  form.append("file", file, file.name || "blob");

  const res = await authedUploadWithRetry(form);
  if (!res) {
    throw new Error("Couldn't reach the server. Check your connection.");
  }
  if (!res.ok) {
    if (res.status === 413) {
      throw new AttachmentTooLargeError(file.size, ATTACH_MAX_BYTES);
    }
    if (res.status === 401) {
      throw new Error("Sign-in expired. Please sign in again.");
    }
    if (res.status === 503) {
      throw new Error("Attachment storage isn't available right now.");
    }
    throw new Error(`Upload failed (HTTP ${res.status}).`);
  }

  const wire = (await res.json()) as Attachment;

  // Tuck a local blob URL onto the attachment so the composer chip can
  // render an instant thumbnail. This field gets stripped by the
  // central send funnel (``useChats.sendMessage``) before the message
  // is broadcast, so it never ends up on the wire.
  const local: Attachment = { ...wire, dataUrl: URL.createObjectURL(file) };

  if (local.kind === "image" && local.dataUrl) {
    const dims = await readImageDimensions(local.dataUrl);
    if (dims) {
      local.width = dims.width;
      local.height = dims.height;
    }
  }

  return local;
}

async function authedUploadWithRetry(form: FormData): Promise<Response | null> {
  const state = useAuth.getState();
  const token = state.accessToken;
  const url = uploadEndpoint();
  // NOTE: don't set Content-Type — the browser fills in the multipart
  // boundary automatically when the body is a FormData.
  const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body: form });
  } catch {
    return null;
  }
  if (res.status !== 401) return res;
  // Try one refresh + retry, same pattern as ``backend-api.tryAuthedFetch``.
  const fresh = await state.refreshAccessToken();
  if (!fresh) return res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${fresh}` },
      body: form,
    });
  } catch {
    return null;
  }
  return res;
}

/**
 * Legacy: read a File as a data URL inlined directly into the message
 * envelope. Used by Phase 1-3 tests and as a fallback path. New code
 * should use ``uploadAttachment``.
 */
export async function fileToAttachment(file: File): Promise<Attachment> {
  if (file.size > ATTACH_MAX_BYTES) {
    throw new AttachmentTooLargeError(file.size, ATTACH_MAX_BYTES);
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.onload = () => resolve(reader.result as string);
    reader.readAsDataURL(file);
  });
  const kind: "image" | "file" = file.type.startsWith("image/") ? "image" : "file";
  const base: Attachment = {
    id: nanoid(10),
    kind,
    name: file.name,
    mime: file.type || "application/octet-stream",
    size: file.size,
    dataUrl,
  };
  if (kind === "image") {
    const dims = await readImageDimensions(dataUrl);
    if (dims) {
      base.width = dims.width;
      base.height = dims.height;
    }
  }
  return base;
}

function readImageDimensions(
  dataUrl: string,
): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    if (typeof window === "undefined" || typeof window.Image === "undefined") {
      resolve(null);
      return;
    }
    // In jsdom and other headless environments, the <img> element never
    // actually decodes the bytes, so neither ``onload`` nor ``onerror``
    // fires. Race against a 300 ms timeout so we don't block the
    // attachment-send path waiting for a callback that never comes.
    const img = new window.Image();
    let done = false;
    const finish = (dims: { width: number; height: number } | null) => {
      if (done) return;
      done = true;
      resolve(dims);
    };
    img.onload = () => finish({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => finish(null);
    setTimeout(() => finish(null), 300);
    img.src = dataUrl;
  });
}

/** Format a byte count for the file-chip subtitle. */
export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
