/// <reference types="vitest/config" />
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import type { Plugin } from "vite";
import { precacheList } from "./sw/precache.mjs";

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

const SW_SOURCE = fileURLToPath(new URL("./sw/sw.js", import.meta.url));
const PUBLIC_DIR = fileURLToPath(new URL("./public/", import.meta.url));

/**
 * Production builds get `/sw.js`: apps/web/sw/sw.js with this build's version and precache
 * list filled in. The version is a hash of the file list, so any change in the app makes a new
 * worker (and the "New version — Reload" prompt).
 */
function serviceWorker(): Plugin {
  return {
    name: "pitika-service-worker",
    apply: "build",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        const precache = precacheList(Object.keys(bundle), readdirSync(PUBLIC_DIR));
        const version = createHash("sha256").update(precache.join("\n")).digest("hex").slice(0, 12);
        const source = readFileSync(SW_SOURCE, "utf8")
          .replace("__PITIKA_VERSION__", version)
          .replace("/* __PITIKA_PRECACHE__ */ []", JSON.stringify(precache));
        this.emitFile({ type: "asset", fileName: "sw.js", source });
      },
    },
  };
}

const serverUrl = new URL(serverTarget);

/**
 * Dev only: a proxied device page that navigates its frame to a path outside /proxy/ (e.g.
 * `location.href = "/login"`) would get this dev server's index.html. Frame navigations are
 * forwarded to the API server instead, which answers with the small "escape" page that hands
 * the path back to the web tab (production does the same in Fastify).
 */
function frameEscapes(): Plugin {
  return {
    name: "pitika-frame-escapes",
    configureServer(server) {
      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const dest = req.headers["sec-fetch-dest"];
        const url = req.url ?? "/";
        if ((dest !== "iframe" && dest !== "frame") || url.startsWith("/proxy/")) {
          next();
          return;
        }
        const upstream = httpRequest(
          {
            host: serverUrl.hostname,
            port: serverUrl.port || 80,
            method: "GET",
            path: url,
            headers: { "sec-fetch-dest": dest, host: req.headers.host ?? "" },
          },
          (answer) => {
            res.writeHead(answer.statusCode ?? 502, answer.headers);
            answer.pipe(res);
          },
        );
        upstream.on("error", () => {
          res.statusCode = 502;
          res.end("PitikaConsole API server unreachable");
        });
        upstream.end();
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), brandAssets(), frameEscapes(), serviceWorker()],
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
      // Web tabs: the built-in reverse proxy (HTTP and WebSocket) lives on the API server.
      "/proxy/": { target: serverTarget, ws: true, changeOrigin: false, xfwd: false },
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
