import type { Config } from "tailwindcss";
import animate from "tailwindcss-animate";

/**
 * ChitChat — shadcn-style design tokens.
 *
 * Monochrome aesthetic: neutral grays for everything, rose as the
 * single accent. Tokens are HSL triplets so the ``hsl(var(--x))``
 * pattern works with Radix's ``data-[state=open]`` enter/exit
 * animations and Tailwind's opacity modifier syntax
 * (``bg-primary/50``).
 */
const config: Config = {
  darkMode: ["class", '[data-theme="dark"]'],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: { "2xl": "1400px" },
    },
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },

        // ── Legacy aliases (phase-7 → shadcn migration) ────────────
        // These keep the un-refactored components rendering while
        // the major surfaces (App / Chat / Compose / Settings /
        // Profile / IconRail) move to the new tokens. Remove once
        // no callers reference these.
        canvas: "hsl(var(--background))",
        surface: "hsl(var(--card))",
        elevated: "hsl(var(--muted))",
        line: "hsl(var(--border))",
        ink: "hsl(var(--foreground))",
        faint: "hsl(var(--muted-foreground) / 0.7)",
        brand: "hsl(var(--primary))",
        "brand-strong": "hsl(var(--primary))",
        danger: "hsl(var(--destructive))",
        success: "hsl(142 76% 36%)", // emerald-600 — no shadcn semantic
        frame: "hsl(var(--background))",
        "frame-soft": "hsl(var(--background))",
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      fontFamily: {
        sans: [
          "Inter",
          "-apple-system",
          "BlinkMacSystemFont",
          "Segoe UI",
          "ui-sans-serif",
          "system-ui",
          "sans-serif",
        ],
        mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "monospace"],
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 180ms ease-out",
        "accordion-up": "accordion-up 180ms ease-out",
      },
    },
  },
  plugins: [animate],
};

export default config;
