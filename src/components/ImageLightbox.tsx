import { AnimatePresence, motion } from "framer-motion";
import { useEffect } from "react";

interface ImageLightboxProps {
  /** ``data:`` URL or remote URL. Lightbox is hidden when ``undefined``. */
  url?: string | undefined;
  name?: string | undefined;
  onClose: () => void;
}

/**
 * Full-screen image viewer. Click backdrop or press Escape to close.
 * Image is capped at 90vw × 90vh and centred; aspect ratio preserved.
 */
export function ImageLightbox({ url, name, onClose }: ImageLightboxProps) {
  useEffect(() => {
    if (!url) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [url, onClose]);

  return (
    <AnimatePresence>
      {url && (
        <motion.div
          key="lightbox"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-[90] flex items-center justify-center bg-black/90 backdrop-blur"
          onClick={onClose}
          role="dialog"
          aria-modal="true"
          aria-label={name ?? "Image preview"}
        >
          <button
            type="button"
            onClick={onClose}
            aria-label="Close image"
            className="absolute right-4 top-4 grid h-10 w-10 place-items-center rounded-full bg-white/10 text-white hover:bg-white/20"
          >
            ×
          </button>
          <motion.img
            initial={{ scale: 0.94, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            exit={{ scale: 0.96, opacity: 0 }}
            transition={{ type: "spring", stiffness: 320, damping: 28 }}
            src={url}
            alt={name ?? "preview"}
            className="max-h-[90vh] max-w-[90vw] rounded-xl shadow-lift"
            onClick={(e) => e.stopPropagation()}
          />
          {name && (
            <div className="absolute bottom-6 left-1/2 -translate-x-1/2 truncate rounded-full bg-white/10 px-3 py-1 font-mono text-[12px] text-white/85">
              {name}
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  );
}
