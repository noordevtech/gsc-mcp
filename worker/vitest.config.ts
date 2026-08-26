import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Tests run inside workerd, so the Durable Object, WebCrypto signing and the
// router are exercised the same way they are in production.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          GSC_DATA_STATE: "all",
          GSC_ALLOW_DESTRUCTIVE: "false",
        },
      },
    }),
  ],
});
