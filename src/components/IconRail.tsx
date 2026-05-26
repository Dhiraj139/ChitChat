import { motion } from "framer-motion";
import {
  Bell,
  Calendar,
  FileText,
  MessageSquare,
  Moon,
  Settings,
  Sun,
  Users,
} from "lucide-react";
import { useChats } from "../hooks/useChats.js";
import { useThemeStore } from "../hooks/useTheme.js";
import { cn } from "../lib/cn.js";
import { spring, staggerDelay } from "../lib/motion.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip.js";

interface IconRailProps {
  onOpenSettings: () => void;
}

/**
 * Left-side icon rail — minimal monochrome strip with Radix Tooltips
 * on every item. Active route shows a primary-tinted background; the
 * Chat route is the only one implemented, so the rest get a "Coming
 * soon" tooltip and disabled styling.
 */
export function IconRail({ onOpenSettings }: IconRailProps) {
  const totalUnread = useChats((s) =>
    Object.values(s.threads).reduce((sum, t) => sum + (t.unreadCount ?? 0), 0),
  );
  const theme = useThemeStore((s) => s.theme);
  const toggleTheme = useThemeStore((s) => s.toggle);

  const topItems: RailItem[] = [
    { key: "logo", label: "ChitChat", isLogo: true },
    { key: "files", icon: FileText, label: "Files — coming soon", disabled: true },
    { key: "calendar", icon: Calendar, label: "Calendar — coming soon", disabled: true },
    { key: "chat", icon: MessageSquare, label: "Chat", active: true },
    {
      key: "notifications",
      icon: Bell,
      label: "Notifications",
      onClick: onOpenSettings,
      badge: totalUnread,
    },
    { key: "contacts", icon: Users, label: "Contacts — coming soon", disabled: true },
  ];

  const bottomItems: RailItem[] = [
    {
      key: "theme",
      icon: theme === "dark" ? Sun : Moon,
      label: theme === "dark" ? "Light mode" : "Dark mode",
      onClick: toggleTheme,
    },
    { key: "settings", icon: Settings, label: "Settings", onClick: onOpenSettings },
  ];

  return (
    <nav
      aria-label="Primary navigation"
      className="flex h-full w-16 shrink-0 flex-col items-center gap-2 border-r bg-background py-4"
    >
      {topItems.map((item, idx) => (
        <RailButton key={item.key} item={item} index={idx} />
      ))}
      <div className="flex-1" />
      {bottomItems.map((item, idx) => (
        <RailButton key={item.key} item={item} index={topItems.length + idx} />
      ))}
    </nav>
  );
}

interface RailItem {
  key: string;
  icon?: React.ComponentType<{ className?: string }>;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  badge?: number;
  isLogo?: boolean;
}

function RailButton({ item, index }: { item: RailItem; index: number }) {
  if (item.isLogo) {
    return (
      <motion.div
        initial={{ opacity: 0, y: -4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ ...spring.tight, delay: staggerDelay(index) }}
        className="mb-2 grid h-10 w-10 place-items-center rounded-lg bg-primary text-primary-foreground"
        aria-label="ChitChat"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
          <path d="M21 12a8 8 0 0 1-11.6 7.16L4 21l1.84-5.4A8 8 0 1 1 21 12Z" />
        </svg>
      </motion.div>
    );
  }
  const Icon = item.icon!;
  const interactive = !item.disabled;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <motion.button
          type="button"
          disabled={item.disabled}
          onClick={item.onClick}
          aria-label={item.label}
          aria-current={item.active ? "page" : undefined}
          initial={{ opacity: 0, x: -4 }}
          animate={{ opacity: 1, x: 0 }}
          transition={{ ...spring.soft, delay: staggerDelay(index) }}
          whileTap={interactive ? { scale: 0.92 } : undefined}
          className={cn(
            "relative grid h-10 w-10 place-items-center rounded-lg transition-colors",
            item.active
              ? "bg-primary/10 text-primary"
              : interactive
                ? "text-muted-foreground hover:bg-muted hover:text-foreground"
                : "text-muted-foreground/40",
          )}
        >
          <Icon className="h-[18px] w-[18px]" />
          {!!item.badge && item.badge > 0 && (
            <span
              aria-hidden
              className="absolute -right-0.5 -top-0.5 grid h-4 min-w-[16px] place-items-center rounded-full bg-primary px-1 text-[9px] font-bold leading-none text-primary-foreground"
            >
              {item.badge > 9 ? "9+" : item.badge}
            </span>
          )}
        </motion.button>
      </TooltipTrigger>
      <TooltipContent side="right">{item.label}</TooltipContent>
    </Tooltip>
  );
}
