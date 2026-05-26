import { AnimatePresence, motion } from "framer-motion";
import { useEffect, useState } from "react";
import { ChatList } from "./components/ChatList.js";
import { ChatView } from "./components/ChatView.js";
import { IconRail } from "./components/IconRail.js";
import { OtpVerify } from "./components/OtpVerify.js";
import { PeerProfilePanel } from "./components/PeerProfilePanel.js";
import { PhoneLogin } from "./components/PhoneLogin.js";
import { ProfileSetup } from "./components/ProfileSetup.js";
import { SettingsSheet } from "./components/SettingsSheet.js";
import { TooltipProvider } from "./components/ui/tooltip.js";
import { useAuth } from "./hooks/useAuth.js";
import { useChats } from "./hooks/useChats.js";
import { useApplyTheme } from "./hooks/useTheme.js";
import { spring, tween } from "./lib/motion.js";

/**
 * Top-level shell. Minimal monochrome aesthetic — single background
 * color, no royal-blue frame. Three panes (icon rail, chat list,
 * chat view) plus an optional right-rail peer profile.
 */
export default function App() {
  useApplyTheme();
  const phase = useAuth((s) => s.phase);
  const me = useAuth((s) => s.me);
  const hydrateFromServer = useAuth((s) => s.hydrateFromServer);
  const chatsInit = useChats((s) => s.init);
  const chatsDestroy = useChats((s) => s.destroy);

  useEffect(() => {
    if (phase === "signed-in" && me) {
      chatsInit(me);
      void hydrateFromServer();
      return () => {
        chatsDestroy();
      };
    }
    return undefined;
  }, [phase, me, chatsInit, chatsDestroy, hydrateFromServer]);

  return (
    <TooltipProvider delayDuration={250}>
      {phase === "signed-in" && me ? (
        <SignedInShell />
      ) : (
        <div className="grid h-full w-full place-items-center bg-background px-6 py-10">
          <AnimatePresence mode="wait">
            {phase === "idle" && <PhoneLogin key="phone" />}
            {phase === "otp" && <OtpVerify key="otp" />}
            {phase === "profile" && <ProfileSetup key="profile" />}
          </AnimatePresence>
        </div>
      )}
    </TooltipProvider>
  );
}

function SignedInShell() {
  const [selectedPeer, setSelectedPeer] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(true);

  return (
    <div className="flex h-full w-full bg-background">
      <IconRail onOpenSettings={() => setSettingsOpen(true)} />

      <div className="flex min-w-0 flex-1">
        {/* Chat list */}
        <div
          className={`${selectedPeer ? "hidden md:flex" : "flex"} md:shrink-0 md:border-r`}
        >
          <ChatList
            selectedPeer={selectedPeer}
            onSelectPeer={setSelectedPeer}
            onOpenSettings={() => setSettingsOpen(true)}
          />
        </div>

        {/* Center */}
        <div
          className={`${selectedPeer ? "flex" : "hidden md:flex"} min-w-0 flex-1`}
        >
          <AnimatePresence mode="wait">
            {selectedPeer ? (
              <motion.div
                key={selectedPeer}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={tween.fade}
                className="flex w-full"
              >
                <ChatView
                  peer={selectedPeer}
                  onBack={() => setSelectedPeer(null)}
                  onSelectPeer={setSelectedPeer}
                  onToggleProfile={() => setProfileOpen((v) => !v)}
                  profileOpen={profileOpen}
                />
              </motion.div>
            ) : (
              <NoChatSelected key="empty" />
            )}
          </AnimatePresence>
        </div>

        {/* Right rail — peer profile */}
        <AnimatePresence mode="wait">
          {selectedPeer && profileOpen && (
            <motion.div
              key={`profile-${selectedPeer}`}
              initial={{ opacity: 0, x: 16, width: 0 }}
              animate={{ opacity: 1, x: 0, width: 320 }}
              exit={{ opacity: 0, x: 16, width: 0 }}
              transition={spring.hero}
              className="hidden overflow-hidden border-l lg:flex"
            >
              <PeerProfilePanel peer={selectedPeer} />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <SettingsSheet open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  );
}

function NoChatSelected() {
  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={tween.fade}
      className="m-auto flex max-w-[360px] flex-col items-center gap-4 px-6 text-center"
    >
      <div className="grid h-14 w-14 place-items-center rounded-full bg-muted text-muted-foreground">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
          <path d="M21 12a8 8 0 0 1-11.6 7.16L4 21l1.84-5.4A8 8 0 1 1 21 12Z" />
        </svg>
      </div>
      <div>
        <h2 className="text-base font-semibold tracking-tight text-foreground">
          No conversation selected
        </h2>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
          Pick a thread from the list, or tap New to find someone by @handle.
        </p>
      </div>
    </motion.div>
  );
}
