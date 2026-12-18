import type { E2EConfig } from "e2e";

export default {
  tests: "delivery.e2e.ts",
  targets: [{ name: "private-git", platform: "tools" }],
  retries: 0, workers: 1, cache: "off", trace: "on", timeout: 90000,
} satisfies E2EConfig;
