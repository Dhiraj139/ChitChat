import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import {
  ATTACH_MAX_BYTES,
  AttachmentTooLargeError,
  formatBytes,
  resolveAttachmentUrl,
  uploadAttachment,
} from "../lib/attachments.js";
import type { Attachment, Message, ReplySnapshot, User } from "../types.js";

interface ComposeBarProps {
  onSend: (text: string, attachments: Attachment[]) => void;
  onTypingChange: (isTyping: boolean) => void;
  me: User;
  peerName: string;
  replyTo: ReplySnapshot | null;
  onCancelReply: () => void;
  editing: Message | null;
  onSubmitEdit: (text: string) => void;
  onCancelEdit: () => void;
}

/** UI cap. The bytes-per-file cap is enforced separately by
 *  ``uploadAttachment``. */
const MAX_ATTACHMENTS_PER_MESSAGE = 4;

export function ComposeBar({
  onSend,
  onTypingChange,
  me: _me,
  peerName: _peerName,
  replyTo,
  onCancelReply,
  editing,
  onSubmitEdit,
  onCancelEdit,
}: ComposeBarProps) {
  const [value, setValue] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasTypingRef = useRef(false);
  const trimmed = value.trim();
  const canSubmit = trimmed.length > 0 || attachments.length > 0;
  const canSend = canSubmit;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 160) + "px";
  }, [value]);

  useEffect(() => {
    return () => {
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
      if (wasTypingRef.current) onTypingChange(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (editing) {
      setValue(editing.text);
      setAttachments([]); // edit is text-only
      textareaRef.current?.focus();
      const len = editing.text.length;
      requestAnimationFrame(() => {
        textareaRef.current?.setSelectionRange(len, len);
      });
    } else {
      setValue("");
      setAttachments([]);
    }
  }, [editing]);

  useEffect(() => {
    if (replyTo) textareaRef.current?.focus();
  }, [replyTo]);

  function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>) {
    setValue(e.target.value);
    if (editing) return;
    const isTypingNow = e.target.value.length > 0;
    if (isTypingNow && !wasTypingRef.current) {
      wasTypingRef.current = true;
      onTypingChange(true);
    }
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    typingTimerRef.current = setTimeout(() => {
      if (wasTypingRef.current) {
        wasTypingRef.current = false;
        onTypingChange(false);
      }
    }, 1600);
  }

  async function ingestFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    setAttachError(null);
    const room = MAX_ATTACHMENTS_PER_MESSAGE - attachments.length;
    if (room <= 0) {
      setAttachError(`Up to ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message.`);
      return;
    }
    const accepted: Attachment[] = [];
    for (const f of list.slice(0, room)) {
      try {
        accepted.push(await uploadAttachment(f));
      } catch (err) {
        if (err instanceof AttachmentTooLargeError) {
          setAttachError(err.message);
        } else if (err instanceof Error) {
          setAttachError(err.message);
        } else {
          setAttachError("Couldn't upload that file.");
        }
      }
    }
    if (accepted.length > 0) {
      setAttachments((prev) => [...prev, ...accepted]);
    }
  }

  function handleSubmit() {
    if (!canSubmit) return;
    if (editing) {
      onSubmitEdit(trimmed);
    } else {
      onSend(trimmed, attachments);
      // The composer's local blob: URLs live on the ``dataUrl`` field
      // for the chip preview only. ``useChats.send`` strips that field
      // before the message hits state or the wire — but we still need
      // to revoke the blob URLs here so the browser releases the
      // underlying File memory.
      revokeBlobUrls(attachments);
      setValue("");
      setAttachments([]);
      setAttachError(null);
      if (wasTypingRef.current) {
        wasTypingRef.current = false;
        onTypingChange(false);
      }
      if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
    }
    textareaRef.current?.focus();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
    if (e.key === "Escape") {
      if (editing) {
        e.preventDefault();
        onCancelEdit();
      } else if (replyTo) {
        e.preventDefault();
        onCancelReply();
      } else if (attachments.length > 0) {
        e.preventDefault();
        setAttachments([]);
      }
    }
  }

  function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
    if (editing) return; // no attachments during edit
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    void ingestFiles(files);
  }

  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragOver(false);
    if (editing) return;
    const files = Array.from(e.dataTransfer?.files ?? []);
    if (files.length === 0) return;
    void ingestFiles(files);
  }

  function handleDragOver(e: React.DragEvent<HTMLDivElement>) {
    if (editing) return;
    if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
      e.preventDefault();
      setIsDragOver(true);
    }
  }

  function handleDragLeave() {
    setIsDragOver(false);
  }

  return (
    <div
      className={`border-t bg-background px-4 py-3 sm:px-5 ${
        isDragOver ? "ring-2 ring-primary/60" : ""
      }`}
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
    >
      <AnimatePresence initial={false}>
        {editing && (
          <motion.div
            key={`edit-${editing.id}`}
            initial={{ opacity: 0, height: 0, y: 8 }}
            animate={{ opacity: 1, height: "auto", y: 0 }}
            exit={{ opacity: 0, height: 0, y: 4 }}
            transition={{ type: "spring", stiffness: 360, damping: 30 }}
            className="overflow-hidden"
          >
            <div className="mb-2 flex items-center gap-2 rounded-xl border-l-2 border-brand bg-elevated px-3 py-2">
              <EditIcon />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11px] font-semibold text-brand">Editing message</div>
                <div className="truncate text-[11px] text-muted">{editing.text}</div>
              </div>
              <button
                type="button"
                onClick={onCancelEdit}
                aria-label="Cancel edit"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-muted transition hover:bg-canvas hover:text-ink"
              >
                ×
              </button>
            </div>
          </motion.div>
        )}

        {!editing && replyTo && (
          <motion.div
            key={`reply-${replyTo.messageId}`}
            initial={{ opacity: 0, height: 0, y: 8 }}
            animate={{ opacity: 1, height: "auto", y: 0 }}
            exit={{ opacity: 0, height: 0, y: 4 }}
            transition={{ type: "spring", stiffness: 360, damping: 30 }}
            className="overflow-hidden"
          >
            <div className="mb-2 flex items-center gap-2 rounded-xl border-l-2 border-brand bg-elevated px-3 py-2">
              <ReplyIcon />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[11px] font-semibold text-brand">
                  Replying to {replyTo.fromDisplayName ?? `@${replyTo.fromUserId}`}
                </div>
                <div className="truncate text-[11px] text-muted">{replyTo.text}</div>
              </div>
              <button
                type="button"
                onClick={onCancelReply}
                aria-label="Cancel reply"
                className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-muted transition hover:bg-canvas hover:text-ink"
              >
                ×
              </button>
            </div>
          </motion.div>
        )}

        {attachments.length > 0 && (
          <motion.div
            key="attach-row"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ type: "spring", stiffness: 360, damping: 30 }}
            className="overflow-hidden"
          >
            <div className="mb-2 flex flex-wrap gap-2">
              {attachments.map((a) => (
                <AttachmentChip
                  key={a.id}
                  attachment={a}
                  onRemove={() => {
                    revokeBlobUrls([a]);
                    setAttachments((p) => p.filter((x) => x.id !== a.id));
                  }}
                />
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {attachError && (
        <div className="mb-2 rounded-lg bg-danger/10 px-3 py-1.5 text-[11px] font-medium text-danger">
          {attachError}
        </div>
      )}

      <div className="flex items-end gap-2 rounded-2xl border bg-card px-2 py-1.5 transition-colors focus-within:border-primary/40">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={!!editing}
          aria-label="Attach file"
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
        >
          <PlusIcon />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,*/*"
          onChange={(e) => {
            if (e.target.files) void ingestFiles(e.target.files);
            e.target.value = "";
          }}
          className="hidden"
        />

        <textarea
          ref={textareaRef}
          rows={1}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={
            editing
              ? "Edit your message…"
              : replyTo
                ? "Type your reply…"
                : "Type a message…"
          }
          className="max-h-[120px] min-h-[24px] flex-1 resize-none bg-transparent px-2 py-2 text-sm leading-snug text-foreground placeholder:text-muted-foreground focus:outline-none"
          aria-label="Type a message"
        />
        <button
          type="button"
          aria-label="Insert emoji"
          className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <SmileIcon />
        </button>
        <motion.button
          type="button"
          onClick={handleSubmit}
          disabled={!canSend}
          whileTap={canSend ? { scale: 0.92 } : undefined}
          transition={{ type: "spring", stiffness: 600, damping: 28 }}
          aria-label={editing ? "Save edit" : "Send message"}
          className={`grid h-9 w-9 shrink-0 place-items-center rounded-full transition-colors ${
            canSend
              ? "bg-primary text-primary-foreground hover:bg-primary/90"
              : "bg-muted text-muted-foreground"
          }`}
        >
          {editing ? <CheckIcon /> : <SendIcon />}
        </motion.button>
      </div>

      <p className="mt-2 px-1 text-[10px] text-muted-foreground">
        Drag, paste, or click + · max {formatBytes(ATTACH_MAX_BYTES)} each ·
        up to {MAX_ATTACHMENTS_PER_MESSAGE} per message
      </p>
    </div>
  );
}

/** Revoke any blob: URLs we minted for in-composer previews. No-op on
 *  attachments that don't carry a local blob URL (e.g. forwarded
 *  attachments whose only field is ``url``). */
function revokeBlobUrls(atts: Attachment[]): void {
  for (const a of atts) {
    if (a.dataUrl && a.dataUrl.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(a.dataUrl);
      } catch {
        /* ignore — some browsers throw on a double-revoke */
      }
    }
  }
}

function AttachmentChip({
  attachment,
  onRemove,
}: {
  attachment: Attachment;
  onRemove: () => void;
}) {
  // Prefer the local blob URL (instant) over the R2-backed url (one
  // network round-trip). Phase 4 uploads always have ``dataUrl`` set
  // by ``uploadAttachment``; the ``url`` fallback is here to keep
  // forwarded / re-shared attachments rendering.
  const previewSrc =
    attachment.dataUrl ?? (attachment.url ? resolveAttachmentUrl(attachment.url) : undefined);
  if (attachment.kind === "image") {
    return (
      <div className="relative h-16 w-16 overflow-hidden rounded-lg border border-line">
        {previewSrc && (
          <img
            src={previewSrc}
            alt={attachment.name ?? "attached image"}
            className="h-full w-full object-cover"
          />
        )}
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Remove ${attachment.name ?? "image"}`}
          className="absolute -right-1 -top-1 grid h-5 w-5 place-items-center rounded-full bg-canvas text-[10px] text-muted shadow-soft hover:bg-elevated hover:text-ink"
        >
          ×
        </button>
      </div>
    );
  }
  return (
    <div className="relative flex max-w-[220px] items-center gap-2 rounded-lg border border-line bg-elevated px-2.5 py-2">
      <FileIcon />
      <div className="min-w-0">
        <div className="truncate text-[12px] font-medium text-ink">{attachment.name}</div>
        <div className="truncate text-[10px] text-muted">{formatBytes(attachment.size)}</div>
      </div>
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${attachment.name ?? "file"}`}
        className="grid h-5 w-5 shrink-0 place-items-center rounded-full text-muted transition hover:text-ink"
      >
        ×
      </button>
    </div>
  );
}

/* ───────────── icons ───────────── */
function SendIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M22 2L11 13" />
      <path d="M22 2l-7 20-4-9-9-4 20-7z" />
    </svg>
  );
}
function CheckIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="5 12 10 17 20 7" />
    </svg>
  );
}
function ReplyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 text-brand">
      <polyline points="9 17 4 12 9 7" />
      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </svg>
  );
}
function EditIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 text-brand">
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
    </svg>
  );
}
function PlusIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}
function SmileIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 14s1.5 2 4 2 4-2 4-2" />
      <line x1="9" y1="9" x2="9.01" y2="9" />
      <line x1="15" y1="9" x2="15.01" y2="9" />
    </svg>
  );
}
function FileIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden className="shrink-0 text-brand">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}
