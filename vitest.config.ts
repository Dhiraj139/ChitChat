import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    globals: false,
    include: [
      "src/**/*.test.ts",
      "src/**/*.test.tsx",
      "party/**/*.test.ts",
      "tests/**/*.test.ts",
    ],
    // Tests run inside jsdom so ``window`` / ``localStorage`` /
    // ``BroadcastChannel`` are present; this matches the production
    // runtime closely enough for store + utility tests.
  },
});
