/**
 * Centralized Framer Motion transition presets.
 *
 * Every animated component in the app pulls its springs from here so
 * the entire UI breathes to the same rhythm. Tuning one preset retunes
 * the whole product.
 *
 * Naming convention:
 *   spring.<feel>    — physics-based, use for layout / list / panel
 *                       transitions where natural movement matters.
 *   tween.<feel>     — duration-based easings, use for fades and other
 *                       changes that shouldn't overshoot.
 *
 * All presets are imported as objects and passed directly to the
 * ``transition`` prop on motion elements.
 */

import type { Transition } from "framer-motion";

/** Spring presets — tuned by hand for "buttery" feel. */
export const spring = {
  /** Soft, slightly bouncy — list items, card mounts. */
  soft: { type: "spring", stiffness: 240, damping: 24, mass: 0.9 } satisfies Transition,
  /** Crisp, no overshoot — header swaps, bubble enters. */
  tight: { type: "spring", stiffness: 380, damping: 30 } satisfies Transition,
  /** Warm, expressive — the kind of pop a button press or a chip
   *  expand wants. Slightly under-damped on purpose. */
  warm: { type: "spring", stiffness: 320, damping: 22 } satisfies Transition,
  /** Slow + deliberate — for hero transitions like panel-pane swaps
   *  where the user's eye needs time to track. */
  hero: { type: "spring", stiffness: 180, damping: 26, mass: 1 } satisfies Transition,
} as const;

/** Tween presets — easing curves for fades + scale. */
export const tween = {
  /** Quick fade — backdrops, hover transitions. */
  fade: { duration: 0.18, ease: [0.32, 0.72, 0, 1] } satisfies Transition,
  /** Medium fade — modal open / close. */
  fadeSlow: { duration: 0.28, ease: [0.32, 0.72, 0, 1] } satisfies Transition,
  /** Crisp linear — progress bars, scrub indicators. */
  linear: { duration: 0.2, ease: "linear" } satisfies Transition,
} as const;

/** Stagger delay for sequential list-item enters. */
export const stagger = {
  /** 24 ms per child — fast enough to feel snappy, slow enough to read. */
  fast: 0.024,
  /** 40 ms per child — for hero lists where each item should land. */
  slow: 0.04,
} as const;

/** Cap a stagger index so a list of 100 items doesn't take 2.4 seconds
 *  to fully arrive. The first ``maxStagger`` items animate in sequence;
 *  everything past that lands at the same time as the cap. */
export function staggerDelay(
  index: number,
  perChild: number = stagger.fast,
  maxStagger = 8,
): number {
  return Math.min(index, maxStagger) * perChild;
}
