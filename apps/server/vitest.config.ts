import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      // Test against shared sources so `pnpm test` does not depend on a prior build.
      "@pitikaconsole/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
    },
  },
  test: {
    include: ["src/**/*.test.ts"],
    environment: "node",
    // The SSH integration tests run real ssh2 handshakes (pure-JS crypto) on slow CI machines.
    testTimeout: 30_000,
  },
});
