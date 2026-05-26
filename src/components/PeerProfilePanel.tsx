import { motion } from "framer-motion";
import { FileText, Image as ImageIcon, Info, Star } from "lucide-react";
import { useMemo } from "react";
import { useChats } from "../hooks/useChats.js";
import { resolveAttachmentUrl, formatBytes } from "../lib/attachments.js";
import { spring, staggerDelay } from "../lib/motion.js";
import type { Attachment, Message, Phone } from "../types.js";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "./ui/accordion.js";
import { UserAvatar } from "./ui/Avatar.js";
import { ScrollArea } from "./ui/scroll-area.js";

interface PeerProfilePanelProps {
  peer: Phone;
}

/**
 * Right-rail peer profile — minimal monochrome shadcn rebuild.
 *
 * Sections are a shadcn ``Accordion`` (Radix under the hood, full a11y).
 * Media + Files are derived from existing message attachments — no new
 * schema. Starred is a placeholder (no backing data yet).
 */
export function PeerProfilePanel({ peer }: PeerProfilePanelProps) {
  const thread = useChats((s) => s.threads[peer]);
  const messages = useChats((s) => s.messagesByPeer[peer] ?? EMPTY);
  const presence = useChats((s) => s.presenceByPhone[peer]);

  const { images, files } = useMemo(() => splitAttachments(messages), [messages]);

  if (!thread) return null;

  const peerName = thread.peerName ?? (thread.peerUserId ? `@${thread.peerUserId}` : peer);

  return (
    <aside
      className="flex h-full w-full flex-col overflow-hidden bg-background"
      aria-label="Peer profile"
    >
      {/* Hero — avatar + name */}
      <div className="flex flex-col items-center gap-3 px-6 pb-5 pt-8">
        <motion.div
          initial={{ scale: 0.92, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={spring.warm}
          className="relative"
        >
          <UserAvatar
            name={peerName}
            seed={thread.peerAvatarSeed ?? thread.peerUserId ?? peer}
            size={88}
          />
          {presence?.online && (
            <span
              aria-hidden
              className="absolute bottom-1 right-1 h-3.5 w-3.5 rounded-full border-[3px] border-background bg-emerald-500"
            />
          )}
        </motion.div>
        <div className="text-center">
          <div className="truncate text-base font-semibold text-foreground">
            {peerName}
          </div>
          {thread.peerStatus ? (
            <div className="mt-0.5 truncate text-xs text-muted-foreground">
              {thread.peerStatus}
            </div>
          ) : thread.peerUserId ? (
            <div className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
              @{thread.peerUserId}
            </div>
          ) : null}
        </div>
      </div>

      {/* Sections */}
      <ScrollArea className="min-h-0 flex-1 px-4">
        <Accordion type="single" collapsible defaultValue="files" className="w-full pb-6">
          <AccordionItem value="starred">
            <AccordionTrigger>
              <SectionLabel icon={<Star className="h-4 w-4" />} text="Starred" />
            </AccordionTrigger>
            <AccordionContent>
              <EmptyState text="Star a message to keep it within reach." hint="Coming soon" />
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="media">
            <AccordionTrigger>
              <SectionLabel
                icon={<ImageIcon className="h-4 w-4" />}
                text="Media"
                count={images.length}
              />
            </AccordionTrigger>
            <AccordionContent>
              {images.length === 0 ? (
                <EmptyState text="Shared photos appear here." />
              ) : (
                <div className="grid grid-cols-3 gap-1.5">
                  {images.slice(0, 18).map((a, idx) => (
                    <MediaThumb key={a.id} attachment={a} index={idx} />
                  ))}
                </div>
              )}
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="files">
            <AccordionTrigger>
              <SectionLabel
                icon={<FileText className="h-4 w-4" />}
                text="Files & Docs"
                count={files.length}
              />
            </AccordionTrigger>
            <AccordionContent>
              {files.length === 0 ? (
                <EmptyState text="Shared files appear here." />
              ) : (
                <ul className="flex flex-col gap-1.5">
                  {files.slice(0, 12).map((a, idx) => (
                    <FileRow key={a.id} attachment={a} index={idx} />
                  ))}
                </ul>
              )}
            </AccordionContent>
          </AccordionItem>

          <AccordionItem value="info" className="border-b-0">
            <AccordionTrigger>
              <SectionLabel icon={<Info className="h-4 w-4" />} text="Information" />
            </AccordionTrigger>
            <AccordionContent>
              <dl className="flex flex-col gap-2">
                {thread.peerUserId && (
                  <InfoRow label="Username" value={`@${thread.peerUserId}`} mono />
                )}
                <InfoRow label="Phone" value={peer} mono />
                {thread.peerStatus && (
                  <InfoRow label="Status" value={thread.peerStatus} />
                )}
                <InfoRow
                  label="Presence"
                  value={
                    presence?.online
                      ? "Online"
                      : presence?.lastSeen
                        ? `Last seen ${new Date(presence.lastSeen).toLocaleString()}`
                        : "Offline"
                  }
                />
              </dl>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      </ScrollArea>
    </aside>
  );
}

/* ───────────── helpers ───────────── */

function SectionLabel({
  icon,
  text,
  count,
}: {
  icon: React.ReactNode;
  text: string;
  count?: number;
}) {
  return (
    <span className="flex items-center gap-2 text-sm font-medium text-foreground">
      <span className="text-muted-foreground">{icon}</span>
      {text}
      {typeof count === "number" && (
        <span className="text-xs font-normal text-muted-foreground">({count})</span>
      )}
    </span>
  );
}

function MediaThumb({ attachment, index }: { attachment: Attachment; index: number }) {
  const src = attachment.url ? resolveAttachmentUrl(attachment.url) : attachment.dataUrl;
  if (!src) return null;
  return (
    <motion.a
      href={src}
      target="_blank"
      rel="noopener noreferrer"
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ ...spring.warm, delay: staggerDelay(index) }}
      className="aspect-square overflow-hidden rounded-md border bg-muted"
      aria-label={`Open ${attachment.name ?? "image"}`}
    >
      <img
        src={src}
        alt={attachment.name ?? "media"}
        className="h-full w-full object-cover transition-transform hover:scale-105"
        loading="lazy"
      />
    </motion.a>
  );
}

function FileRow({ attachment, index }: { attachment: Attachment; index: number }) {
  const src = attachment.url ? resolveAttachmentUrl(attachment.url) : attachment.dataUrl;
  const ext = (attachment.name ?? "").split(".").pop()?.toUpperCase() ?? "FILE";
  return (
    <motion.li
      initial={{ opacity: 0, x: 6 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ ...spring.soft, delay: staggerDelay(index) }}
    >
      <a
        href={src ?? "#"}
        target="_blank"
        rel="noopener noreferrer"
        download={attachment.name ?? "file"}
        className="flex items-center gap-2.5 rounded-md px-2 py-2 transition-colors hover:bg-accent"
      >
        <span
          aria-hidden
          className="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-muted text-[9px] font-bold text-muted-foreground"
        >
          {ext.slice(0, 4)}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-medium text-foreground">
            {attachment.name ?? "file"}
          </span>
          <span className="block truncate text-[10px] text-muted-foreground">
            {formatBytes(attachment.size)}
          </span>
        </span>
      </a>
    </motion.li>
  );
}

function EmptyState({ text, hint }: { text: string; hint?: string }) {
  return (
    <div className="rounded-md bg-muted/40 px-3 py-4 text-center text-xs text-muted-foreground">
      <div>{text}</div>
      {hint && <div className="mt-0.5 text-[10px] uppercase tracking-widest opacity-70">{hint}</div>}
    </div>
  );
}

function InfoRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b pb-2 last:border-0 last:pb-0">
      <dt className="text-[10px] uppercase tracking-widest text-muted-foreground">
        {label}
      </dt>
      <dd
        className={`min-w-0 truncate text-xs text-foreground ${mono ? "font-mono" : ""}`}
      >
        {value}
      </dd>
    </div>
  );
}

const EMPTY: Message[] = [];

function splitAttachments(messages: Message[]): {
  images: Attachment[];
  files: Attachment[];
} {
  const images: Attachment[] = [];
  const files: Attachment[] = [];
  for (const m of messages) {
    if (m.deletedAt || !m.attachments) continue;
    for (const a of m.attachments) {
      if (a.kind === "image") images.push(a);
      else files.push(a);
    }
  }
  return { images: images.reverse(), files: files.reverse() };
}
