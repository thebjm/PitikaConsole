/// <reference types="vitest/config" />
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const serverTarget = process.env.PITIKA_DEV_SERVER_URL ?? "http://127.0.0.1:8080";

const BRAND_DIR = fileURLToPath(new URL("./brand/", import.meta.url));

const BRAND_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  ico: "image/x-icon",
};

/**
 * Logo and icons. The images are kept in the repository as base64 text (`brand/<file>.b64`)
 * because the repository sync only carries UTF-8 files; this plugin turns them back into real
 * image files: `/brand/<file>` (and `/favicon.ico`) in dev, and the same paths in `dist/`.
 */
function brandAssets(): Plugin {
  const files = () =>
    readdirSync(BRAND_DIR)
      .filter((name) => name.endsWith(".b64"))
      .map((name) => {
        const file = name.slice(0, -4);
        const publicPath = file === "favicon.ico" ? file : `brand/${file}`;
        const extension = file.split(".").pop() ?? "";
        return {
          publicPath,
          type: BRAND_TYPES[extension] ?? "application/octet-stream",
          bytes: () => Buffer.from(readFileSync(BRAND_DIR + name, "utf8").trim(), "base64"),
        };
      });
  return {
    name: "pitika-brand-assets",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0] ?? "";
        const match = files().find((file) => `/${file.publicPath}` === path);
        if (!match) {
          next();
          return;
        }
        res.setHeader("Content-Type", match.type);
        res.end(match.bytes());
      });
    },
    generateBundle() {
      for (const file of files()) {
        this.emitFile({ type: "asset", fileName: file.publicPath, source: file.bytes() });
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), brandAssets()],
  resolve: {
    alias: {
      // Bundle shared from source: one less build step in dev, identical code in prod.
      "@pitikaconsole/shared": fileURLToPath(
        new URL("../../packages/shared/src/index.ts", import.meta.url),
      ),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: serverTarget, ws: true, changeOrigin: false },
    },
  },
  preview: { host: "127.0.0.1", port: 4173 },
  build: {
    outDir: "dist",
    sourcemap: true,
    target: "es2022",
    rolldownOptions: {
      output: {
        // Long-lived vendor chunks cache well across app releases.
        codeSplitting: {
          groups: [
            { name: "dockview", test: /node_modules[\\/]dockview/ },
            { name: "react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
            // Loaded on demand when the first RDP/VNC/Telnet tab opens.
            { name: "guacamole", test: /node_modules[\\/]guacamole-common-js[\\/]/ },
            { name: "vendor", test: /node_modules/ },
          ],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    css: false,
  },
});
