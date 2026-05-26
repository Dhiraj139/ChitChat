/**
 * ``cn`` — the conventional class merger across the app.
 *
 * Combines ``clsx`` (conditional class names) with ``tailwind-merge``
 * (resolves Tailwind class collisions so the LAST class wins, even
 * when a shadcn primitive's default variant collides with a caller
 * override). Every component in ``src/components/ui/`` uses this.
 */

import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
