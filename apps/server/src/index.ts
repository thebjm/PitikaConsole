import { buildApp } from "./app.js";
import { startHttpRedirect } from "./tls/redirect.js";
import { ConfigError, loadConfig } from "./config.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const app = await buildApp({ config });
  let redirect: { close: () => Promise<void> } | null = null;

  const shutdown = (signal: string): void => {
    app.log.info({ signal }, "shutting down");
    Promise.all([app.close(), redirect?.close()]).then(
      () => process.exit(0),
      (error: unknown) => {
        app.log.error({ err: error }, "error during shutdown");
        process.exit(1);
      },
    );
  };
  process.once("SIGINT", () => {
    shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    shutdown("SIGTERM");
  });

  await app.listen({ host: config.host, port: config.port });
  if (config.tlsEnabled) {
    const info = app.ctx.tls.info();
    app.log.info(
      {
        source: info?.source,
        subject: info?.subject,
        sans: info?.sans,
        validTo: info?.validTo,
        fingerprintSha256: info?.fingerprintSha256,
      },
      `HTTPS on port ${String(config.port)}`,
    );
    if (config.httpRedirectPort !== null) {
      redirect = await startHttpRedirect({
        host: config.host,
        port: config.httpRedirectPort,
        httpsPort: config.tlsPublicPort,
      });
      app.log.info(`HTTP port ${String(config.httpRedirectPort)} redirects to HTTPS`);
    }
  }
  app.log.info(
    { dataDir: config.dataDir, setupComplete: app.ctx.auth.hasUsers() },
    app.ctx.auth.hasUsers()
      ? "vault is locked: each user unlocks it with their own master password"
      : "first run: open the web UI to create the admin account",
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `Fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
