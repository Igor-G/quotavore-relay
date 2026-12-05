import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.toml" },
      // the tests make thousands of calls from a handful of addresses: the everyday caps are
      // raised here, and each one has its own test (PLATE stays low to be tested)
      miniflare: {
        bindings: { BOXES_PER_HOUR: "100000", MAX_BOXES: "100000" },
        ratelimits: {
          RATE: { namespace_id: "1001", simple: { limit: 100000, period: 60 } },
          PLATE: { namespace_id: "1002", simple: { limit: 60, period: 60 } },
        },
      },
    }),
  ],
  test: { testTimeout: 30_000 },
});
