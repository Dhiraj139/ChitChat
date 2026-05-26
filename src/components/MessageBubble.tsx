import { AnimatePresence, motion } from "framer-motion";
import { useState } from "react";
import { formatBytes, resolveAttachmentUrl } from "../lib/attachments.js";
import { renderInlineMarkdown } from "../lib/markdown.js";
import type { Attachment, Message, Phone } from "../types.js";

interface BubbleProps {
  message: Message;
  isMine: boolean;
  position: "solo" | "first" | "middle" | "last";
  formattedTime: string;
  myPhone: Phone;
  /** Is this message the one currently pinned at the top of the
   *  thread? Drives the pin badge. */
  isPinned?: boolean;
  onReply: (message: Message) => void;
  onReact: (messageId: string, emoji: string) => void;
  onEdit: (message: Message) => void;
  onDelete: (messageId: string) => void;
  onPin: (messageId: string) => void;
  onForward: (message: Message) => void;
  onOpenImage: (url: string, name?: string) => void;
  onJumpToReplyParent?: (parentId: string) => void;
}

const REACTION_EMOJIS = ["👍", "❤️", "😂", "🎉", "😮", "🙏"] as const;

export function MessageBubble({
  message,
  isMine,
  position,
  formattedTime,
  myPhone,
  isPinned,
  onReply,
  onReact,
  onEdit,
  onDelete,
  onPin,
  onForward,
  onOpenImage,
  onJumpToReplyParent,
}: BubbleProps) {
  const showTime = position === "solo" || position === "last";
  const tailSide = isMine ? "right" : "left";
  const radii = bubbleCornerRadii(position, tailSide);
  const [pickerOpen, setPickerOpen] = useState(false);
  const isDeleted = !!message.deletedAt;
  const isEdited = !!message.editedAt && !isDeleted;

  const reactionEntries =
    !isDeleted && message.reactions
      ? Object.entries(message.reactions).filter(([, ph]) => ph.length > 0)
      : [];

  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, y: 6, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ type: "spring", stiffness: 380, damping: 28, mass: 0.7 }}
      className={`group/bubble relative flex w-full ${isMine ? "justify-end" : "justify-start"}`}
      data-message-id={message.id}
    >
      <div className={`flex max-w-[78%] flex-col gap-1 ${isMine ? "items-end" : "items-start"}`}>
        {message.replyTo && !isDeleted && (
          <button
            type="button"
            onClick={() =>
              onJumpToReplyParent && message.replyTo
                ? onJumpToReplyParent(message.replyTo.messageId)
                : undefined
            }
            className={`max-w-full overflow-hidden rounded-lg border-l-2 border-brand bg-elevated/70 px-2 py-1 text-left text-[11px] leading-snug transition hover:bg-elevated ${
              isMine ? "self-end" : "self-start"
            }`}
            aria-label="Jump to the message being replied to"
          >
            <span className="block truncate font-semibold text-brand">
              {message.replyTo.fromDisplayName ?? `@${message.replyTo.fromUserId}`}
            </span>
            <span className="block truncate text-muted">
              {message.replyTo.text || <em>empty</em>}
            </span>
          </button>
        )}

        <div className="relative flex items-end gap-1.5">
          {isMine && !isDeleted && (
            <HoverToolbar
              isMine
              isOwn
              isPinned={!!isPinned}
              pickerOpen={pickerOpen}
              onTogglePicker={() => setPickerOpen((v) => !v)}
              onReply={() => onReply(message)}
              onEdit={() => onEdit(message)}
              onDelete={() => onDelete(message.id)}
              onPin={() => onPin(message.id)}
              onForward={() => onForward(message)}
              onReact={(emoji) => {
                onReact(message.id, emoji);
                setPickerOpen(false);
              }}
            />
          )}

          <div
            className={`px-3.5 py-2 text-[14px] leading-snug ${
              isDeleted
                ? "border border-dashed italic text-muted-foreground"
                : isMine
                  ? "bg-primary text-primary-foreground"
                  : "bg-muted text-foreground"
            }`}
            style={{
              borderTopLeftRadius: radii.tl,
              borderTopRightRadius: radii.tr,
              borderBottomLeftRadius: radii.bl,
              borderBottomRightRadius: radii.br,
              willChange: "transform, opacity",
            }}
          >
            {isDeleted ? (
              <span className="whitespace-pre-wrap break-words">
                {isMine ? "You deleted this message" : "This message was deleted"}
              </span>
            ) : (
              <div className="flex flex-col gap-2">
                {message.forwardedFrom && (
                  <div
                    className={`flex items-center gap-1 text-[10px] font-semibold uppercase tracking-[0.12em] ${
                      isMine ? "text-white/75" : "text-muted"
                    }`}
                  >
                    <ForwardLabelIcon />
                    Forwarded from{" "}
                    {message.forwardedFrom.fromDisplayName ??
                      `@${message.forwardedFrom.fromUserId}`}
                  </div>
                )}
                {message.attachments && message.attachments.length > 0 && (
                  <div className="flex flex-col gap-1.5">
                    {message.attachments.map((a) => (
                      <AttachmentView
                        key={a.id}
                        attachment={a}
                        isMine={isMine}
                        onOpenImage={onOpenImage}
                      />
                    ))}
                  </div>
                )}
                {message.text && (
                  <span
                    className="md-body whitespace-pre-wrap break-words"
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: ``renderInlineMarkdown`` escapes HTML before applying the four allowed inline-markdown shapes.
                    dangerouslySetInnerHTML={{ __html: renderInlineMarkdown(message.text) }}
                  />
                )}
              </div>
            )}
          </div>

          {!isMine && !isDeleted && (
            <HoverToolbar
              isMine={false}
              isOwn={false}
              isPinned={!!isPinned}
              pickerOpen={pickerOpen}
              onTogglePicker={() => setPickerOpen((v) => !v)}
              onReply={() => onReply(message)}
              onEdit={() => onEdit(message)}
              onDelete={() => onDelete(message.id)}
              onPin={() => onPin(message.id)}
              onForward={() => onForward(message)}
              onReact={(emoji) => {
                onReact(message.id, emoji);
                setPickerOpen(false);
              }}
            />
          )}
        </div>

        {reactionEntries.length > 0 && (
          <div className={`flex flex-wrap gap-1 ${isMine ? "self-end" : "self-start"}`}>
            {reactionEntries.map(([emoji, reactors]) => {
              const mine = reactors.includes(myPhone);
              return (
                <motion.button
                  key={emoji}
                  type="button"
                  layout
                  initial={{ opacity: 0, scale: 0.7 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ type: "spring", stiffness: 500, damping: 26 }}
                  onClick={() => onReact(message.id, emoji)}
                  className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-[12px] transition ${
                    mine
                      ? "border-brand/55 bg-brand/15 text-ink"
                      : "border-line bg-elevated text-muted hover:bg-surface"
                  }`}
                  aria-pressed={mine}
                  aria-label={`${emoji}: ${reactors.length} ${mine ? "(you reacted)" : ""}`}
                >
                  <span>{emoji}</span>
                  <span className="tabular-nums text-[11px] font-semibold">{reactors.length}</span>
                </motion.button>
              );
            })}
          </div>
        )}

        {showTime && (
          <span
            className={`mt-0.5 flex items-center gap-1 text-[10px] font-medium ${
              isMine ? "text-muted" : "text-faint"
            }`}
          >
            {formattedTime}
            {isEdited && <span className="text-faint">· edited</span>}
            {isMine && !isDeleted && <ReadReceiptTicks message={message} />}
          </span>
        )}
      </div>
    </motion.div>
  );
}

/** ✓ for sent (no ack), ✓✓ for delivered (gray), ✓✓ (brand-colored) for
 *  read. Mirrors the iMessage / WhatsApp convention. */
function ReadReceiptTicks({ message }: { message: Message }) {
  if (message.readAt) {
    return (
      <span className="ml-0.5 text-brand-strong" aria-label="Read">
        <DoubleCheckIcon />
      </span>
    );
  }
  if (message.deliveredAt) {
    return (
      <span className="ml-0.5 text-muted" aria-label="Delivered">
        <DoubleCheckIcon />
      </span>
    );
  }
  return (
    <span className="ml-0.5 text-faint" aria-label="Sent">
      <SingleCheckIcon />
    </span>
  );
}

function HoverToolbar({
  isMine,
  isOwn,
  isPinned,
  pickerOpen,
  onTogglePicker,
  onReply,
  onEdit,
  onDelete,
  onPin,
  onForward,
  onReact,
}: {
  isMine: boolean;
  isOwn: boolean;
  isPinned: boolean;
  pickerOpen: boolean;
  onTogglePicker: () => void;
  onReply: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onPin: () => void;
  onForward: () => void;
  onReact: (emoji: string) => void;
}) {
  return (
    <div
      className={`pointer-events-none flex shrink-0 items-center gap-1 self-center opacity-0 transition-opacity group-hover/bubble:pointer-events-auto group-hover/bubble:opacity-100 ${
        pickerOpen ? "pointer-events-auto opacity-100" : ""
      }`}
    >
      <div className="relative">
        <button
          type="button"
          onClick={onTogglePicker}
          aria-label="Add reaction"
          aria-expanded={pickerOpen}
          className="grid h-7 w-7 place-items-center rounded-full border border-line bg-canvas/95 text-muted shadow-soft transition hover:text-ink"
        >
          <SmileIcon />
        </button>
        <AnimatePresence>
          {pickerOpen && (
            <motion.div
              initial={{ opacity: 0, y: 4, scale: 0.92 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 4, scale: 0.95 }}
              transition={{ type: "spring", stiffness: 420, damping: 28 }}
              className={`absolute bottom-full z-10 mb-1 flex items-center gap-0.5 rounded-full border border-line bg-canvas/95 px-1.5 py-1 shadow-lift ${
                isMine ? "right-0" : "left-0"
              }`}
              role="menu"
            >
              {REACTION_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => onReact(emoji)}
                  className="grid h-8 w-8 place-items-center rounded-full text-[18px] transition hover:scale-125"
                  aria-label={`React with ${emoji}`}
                >
                  {emoji}
                </button>
              ))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <button
        type="button"
        onClick={onReply}
        aria-label="Reply to this message"
        className="grid h-7 w-7 place-items-center rounded-full border border-line bg-canvas/95 text-muted shadow-soft transition hover:text-ink"
      >
        <ReplyIcon />
      </button>

      <button
        type="button"
        onClick={onForward}
        aria-label="Forward this message"
        className="grid h-7 w-7 place-items-center rounded-full border border-line bg-canvas/95 text-muted shadow-soft transition hover:text-ink"
      >
        <ForwardIcon />
      </button>

      <button
        type="button"
        onClick={onPin}
        aria-pressed={isPinned}
        aria-label={isPinned ? "Unpin this message" : "Pin this message"}
        className={`grid h-7 w-7 place-items-center rounded-full border border-line bg-canvas/95 shadow-soft transition ${
          isPinned ? "text-brand" : "text-muted hover:text-ink"
        }`}
      >
        <PinIcon />
      </button>

      {isOwn && (
        <>
          <button
            type="button"
            onClick={onEdit}
            aria-label="Edit this message"
            className="grid h-7 w-7 place-items-center rounded-full border border-line bg-canvas/95 text-muted shadow-soft transition hover:text-ink"
          >
            <EditIcon />
          </button>
          <button
            type="button"
            onClick={onDelete}
            aria-label="Delete this message"
            className="grid h-7 w-7 place-items-center rounded-full border border-line bg-canvas/95 text-muted shadow-soft transition hover:text-danger"
          >
            <TrashIcon />
          </button>
        </>
      )}
    </div>
  );
}

function AttachmentView({
  attachment,
  isMine,
  onOpenImage,
}: {
  attachment: Attachment;
  isMine: boolean;
  onOpenImage: (url: string, name?: string) => void;
}) {
  // Prefer the Phase 4 R2 ``url`` (canonical, survives reloads + works
  // cross-device). Fall back to ``dataUrl`` so Phase 1-3 messages
  // already in localStorage keep rendering until they age out.
  const src = attachment.url
    ? resolveAttachmentUrl(attachment.url)
    : attachment.dataUrl;
  if (!src) {
    return (
      <div
        className={`flex max-w-[260px] items-center gap-2 rounded-xl px-3 py-2 ${
          isMine ? "bg-white/15 text-white" : "bg-canvas text-muted"
        }`}
      >
        <FileIcon mine={isMine} />
        <div className="min-w-0 flex-1 truncate text-[13px] italic opacity-75">
          attachment unavailable
        </div>
      </div>
    );
  }
  if (attachment.kind === "image") {
    return (
      <button
        type="button"
        onClick={() => onOpenImage(src, attachment.name)}
        className="block max-w-[260px] overflow-hidden rounded-xl"
        aria-label={`Open ${attachment.name ?? "image"}`}
      >
        <img
          src={src}
          alt={attachment.name ?? "attached image"}
          className="h-auto w-full object-cover"
          loading="lazy"
        />
      </button>
    );
  }
  // Phase 7 file card — square white tile with a large file-type chip
  // and a small download arrow in the bottom-right. Matches the mockup
  // style and reads identically inside both sender and receiver bubbles.
  const ext = (attachment.name ?? "").split(".").pop()?.toUpperCase() ?? "FILE";
  const tone = fileToneFor(ext);
  return (
    <a
      href={src}
      download={attachment.name ?? "file"}
      target="_blank"
      rel="noopener noreferrer"
      className="group/file relative flex h-[124px] w-[112px] flex-col items-center justify-between overflow-hidden rounded-2xl border border-line bg-surface p-3 text-ink shadow-soft transition hover:-translate-y-0.5 hover:shadow-lift"
      aria-label={`Download ${attachment.name ?? "file"}`}
    >
      <span
        aria-hidden
        className={`mt-1 grid h-[58px] w-[48px] place-items-center rounded-lg text-[11px] font-bold ${tone}`}
      >
        {ext.slice(0, 4)}
      </span>
      <div className="w-full min-w-0">
        <div className="truncate text-center text-[10.5px] font-semibold text-ink">
          {attachment.name ?? "file"}
        </div>
        <div className="truncate text-center text-[9px] text-muted">
          {formatBytes(attachment.size)}
        </div>
      </div>
      <span className="absolute bottom-1.5 right-1.5 grid h-5 w-5 place-items-center rounded-full bg-elevated text-muted transition group-hover/file:bg-brand group-hover/file:text-white">
        <DownloadIcon />
      </span>
    </a>
  );
}

/** File-type chip color, used inside attachment cards. Same logic as
 *  ``PeerProfilePanel.fileToneFor`` — kept local to avoid an import
 *  cycle. */
function fileToneFor(ext: string): string {
  if (/^PDF$/.test(ext)) return "bg-red-100 text-red-600";
  if (/^DOCX?$/.test(ext)) return "bg-sky-100 text-sky-600";
  if (/^XLSX?$/.test(ext) || /^CSV$/.test(ext)) return "bg-emerald-100 text-emerald-600";
  if (/^ZIP$|^RAR$|^7Z$/.test(ext)) return "bg-amber-100 text-amber-600";
  if (/^TXT$|^MD$/.test(ext)) return "bg-slate-100 text-slate-600";
  if (/^PPTX?$/.test(ext)) return "bg-orange-100 text-orange-600";
  return "bg-elevated text-muted";
}

function bubbleCornerRadii(
  position: BubbleProps["position"],
  tailSide: "left" | "right",
): { tl: number; tr: number; bl: number; br: number } {
  const ROUND = 20;
  const TIGHT = 6;
  if (position === "solo") return { tl: ROUND, tr: ROUND, bl: ROUND, br: ROUND };
  if (tailSide === "right") {
    return {
      tl: ROUND,
      tr: position === "first" ? ROUND : TIGHT,
      bl: ROUND,
      br: position === "last" ? ROUND : TIGHT,
    };
  }
  return {
    tl: position === "first" ? ROUND : TIGHT,
    tr: ROUND,
    bl: position === "last" ? ROUND : TIGHT,
    br: ROUND,
  };
}

export function TypingBubble() {
  return (
    <motion.div
      initial={{ opacity: 0, y: 6, scale: 0.95 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, y: 4 }}
      transition={{ type: "spring", stiffness: 360, damping: 26 }}
      className="flex justify-start"
      aria-label="The other person is typing"
    >
      <div className="flex items-center gap-1 rounded-full bg-elevated px-4 py-3 shadow-soft">
        <span className="typing-dot h-2 w-2 rounded-full bg-muted" />
        <span className="typing-dot h-2 w-2 rounded-full bg-muted" />
        <span className="typing-dot h-2 w-2 rounded-full bg-muted" />
      </div>
    </motion.div>
  );
}

/* ───────────── icons ───────────── */
function SmileIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M8 14s1.5 2 4 2 4-2 4-2" />
      <line x1="9" y1="9" x2="9.01" y2="9" />
      <line x1="15" y1="9" x2="15.01" y2="9" />
    </svg>
  );
}
function ReplyIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="9 17 4 12 9 7" />
      <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
    </svg>
  );
}
function EditIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
      <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
    </svg>
  );
}
function TrashIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="3 6 5 6 21 6" />
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </svg>
  );
}
function SingleCheckIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="5 12 10 17 20 7" />
    </svg>
  );
}
function DoubleCheckIcon() {
  return (
    <svg width="14" height="12" viewBox="0 0 28 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="3 13 8 18 18 8" />
      <polyline points="10 13 15 18 25 8" />
    </svg>
  );
}
function PinIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="12" y1="17" x2="12" y2="22" />
      <path d="M5 17h14l-2-7H7l-2 7z" />
      <path d="M12 10V3" />
      <path d="M9 3h6" />
    </svg>
  );
}
function ForwardIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="15 17 20 12 15 7" />
      <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
    </svg>
  );
}
function ForwardLabelIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="15 17 20 12 15 7" />
      <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
    </svg>
  );
}
function FileIcon({ mine }: { mine?: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={`shrink-0 ${mine ? "text-white" : "text-brand"}`}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
    </svg>
  );
}
function DownloadIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}
