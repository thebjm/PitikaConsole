#!/usr/bin/env node
// Container health check: the server answers /api/v1/health and the remote engine accepts
// connections on 127.0.0.1. Exit 0 = healthy. The self-signed certificate is expected here, so
// this one local request does not verify it.
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";

const port = Number(process.env.PITIKA_PORT ?? "8443");
const tls = ["on", "true", "1"].includes((process.env.PITIKA_TLS ?? "off").toLowerCase());
const enginePort = Number(process.env.PITIKA_ENGINE_PORT ?? "4822");

function server() {
  return new Promise((resolve) => {
    const req = (tls ? httpsRequest : httpRequest)(
      {
        host: "127.0.0.1",
        port,
        path: "/api/v1/health",
        timeout: 4000,
        ...(tls ? { rejectUnauthorized: false, servername: "localhost" } : {}),
      },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

function engine() {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port: enginePort, timeout: 3000 });
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.on("error", () => resolve(false));
  });
}

const [serverOk, engineOk] = await Promise.all([server(), engine()]);
if (!serverOk) process.stderr.write("server health check failed\n");
if (!engineOk) process.stderr.write("remote engine is not listening\n");
process.exit(serverOk && engineOk ? 0 : 1);
