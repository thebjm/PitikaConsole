import { afterEach, describe, expect, it } from "vitest";
import { startFakeWinrm } from "../test/fake-winrm.js";
import type { FakeWinrm, FakeWinrmOptions } from "../test/fake-winrm.js";
import { WinrmClient } from "./client.js";
import { WinrmHttp, WinrmTransportError, signatureOidFromDer } from "./http.js";
import type { WinrmEndpoint } from "./http.js";
import { decodeClixml, parseFault, parseReceive } from "./soap.js";
import { X509Certificate } from "node:crypto";

let fake: FakeWinrm | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

async function setup(
  options: Partial<FakeWinrmOptions> & Pick<FakeWinrmOptions, "https" | "auth">,
  endpoint: Partial<WinrmEndpoint> = {},
) {
  fake = await startFakeWinrm({
    username: "WINPC\\admin",
    password: "S3cret!pass",
    onCommand: (script) => ({ stdout: `ran:${script.length}\n`, exitCode: 0 }),
    ...options,
  });
  const client = new WinrmClient({
    host: "127.0.0.1",
    port: fake.port,
    https: options.https,
    auth: options.auth,
    username: "WINPC\\admin",
    password: "S3cret!pass",
    ca: fake.certPem,
    rejectUnauthorized: true,
    requestTimeoutMs: 5000,
    ...endpoint,
  });
  return { fake, client };
}

const ps = (script: string) =>
  `powershell -NoProfile -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;

describe("WinRM client against the fake server", () => {
  it("runs a command over HTTP with NTLM message encryption", async () => {
    const { fake, client } = await setup({
      https: false,
      auth: "ntlm",
      onCommand: (script) => ({ stdout: `hello ${script}\n`, exitCode: 0 }),
    });
    const result = await client.run(ps("Get-Service"), { timeoutMs: 5000, maxBytes: 1000 });
    expect(result).toMatchObject({ code: 0, stdout: "hello Get-Service\n", truncated: false });
    expect(fake.scripts).toEqual(["Get-Service"]);
    expect(fake.openShells.size).toBe(0);
    expect(fake.plaintextRejected).toBe(0);
    expect(fake.authentications[0]).toMatchObject({
      user: "admin",
      domain: "WINPC",
      channelBinding: false,
    });
    // A second command reuses the signed-in connection (sequence numbers keep counting).
    await client.run(ps("again"), { timeoutMs: 5000, maxBytes: 1000 });
    expect(fake.authentications).toHaveLength(1);
    client.close();
  });

  it("runs over HTTPS with NTLM and sends a channel binding", async () => {
    const { fake, client } = await setup({ https: true, auth: "ntlm" });
    const result = await client.run(ps("x"), { timeoutMs: 5000, maxBytes: 1000 });
    expect(result.code).toBe(0);
    expect(fake.authentications[0]?.channelBinding).toBe(true);
    client.close();
  });

  it("runs over HTTPS with Basic", async () => {
    const { fake, client } = await setup(
      { https: true, auth: "basic" },
      { username: "WINPC\\admin" },
    );
    const result = await client.run(ps("x"), { timeoutMs: 5000, maxBytes: 1000 });
    expect(result.code).toBe(0);
    expect(fake.openShells.size).toBe(0);
    client.close();
  });

  it("refuses Basic over plain HTTP before connecting", () => {
    expect(
      () =>
        new WinrmHttp({
          host: "127.0.0.1",
          port: 5985,
          https: false,
          auth: "basic",
          username: "u",
          password: "p",
          rejectUnauthorized: true,
          requestTimeoutMs: 1000,
        }),
    ).toThrow(/only allowed over HTTPS/);
  });

  it("reports a wrong password as auth_failed", async () => {
    const { client } = await setup({ https: false, auth: "ntlm" }, { password: "wrong" });
    await expect(client.run(ps("x"), { timeoutMs: 5000, maxBytes: 100 })).rejects.toMatchObject({
      code: "auth_failed",
    });
    client.close();
  });

  it("rejects an untrusted certificate unless told to ignore it", async () => {
    const { client } = await setup({ https: true, auth: "ntlm" }, { ca: undefined });
    await expect(client.run(ps("x"), { timeoutMs: 5000, maxBytes: 100 })).rejects.toMatchObject({
      code: "tls_failed",
    });
    client.close();
    const relaxed = new WinrmClient({
      host: "127.0.0.1",
      port: fake?.port ?? 0,
      https: true,
      auth: "ntlm",
      username: "WINPC\\admin",
      password: "S3cret!pass",
      rejectUnauthorized: false,
      requestTimeoutMs: 5000,
    });
    expect((await relaxed.run(ps("x"), { timeoutMs: 5000, maxBytes: 100 })).code).toBe(0);
    relaxed.close();
  });

  it("detects a tampered encrypted reply", async () => {
    const { client } = await setup({ https: false, auth: "ntlm", corruptReplies: true });
    await expect(client.run(ps("x"), { timeoutMs: 5000, maxBytes: 100 })).rejects.toThrow(
      /signature/,
    );
    client.close();
  });

  it("returns stderr (CLIXML decoded) and the exit code", async () => {
    const clixml =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><S S="Error">Cannot find any service with service name \'nope\'._x000D__x000A_</S></Objs>';
    const { client } = await setup({
      https: false,
      auth: "ntlm",
      onCommand: () => ({ stderr: clixml, exitCode: 1 }),
    });
    const result = await client.run(ps("x"), { timeoutMs: 5000, maxBytes: 10_000 });
    expect(result.code).toBe(1);
    expect(result.stderr).toBe("Cannot find any service with service name 'nope'.");
    client.close();
  });

  it("caps output", async () => {
    const { client } = await setup({
      https: true,
      auth: "ntlm",
      onCommand: () => ({ stdout: "x".repeat(500), exitCode: 0 }),
    });
    const result = await client.run(ps("x"), { timeoutMs: 5000, maxBytes: 100 });
    expect(result.stdout).toHaveLength(100);
    expect(result.truncated).toBe(true);
    client.close();
  });

  it("streams output across operation timeouts and cleans up on close", async () => {
    const { fake, client } = await setup({
      https: false,
      auth: "ntlm",
      onCommand: () => ({ endless: true }),
    });
    const lines: string[] = [];
    const handle = await client.stream(ps("follow"), {
      onStdout: (text) => lines.push(text),
      onStderr: () => undefined,
      onExit: () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (lines.length >= 4) {
          clearInterval(timer);
          resolve();
        }
      }, 10);
    });
    await handle.close();
    expect(lines.slice(0, 2)).toEqual(["line 1\n", "line 2\n"]);
    expect(lines[2]).toBe("line 4\n"); // line 3 was an operation timeout, polled again
    expect(fake.signals).toBe(1);
    expect(fake.openShells.size).toBe(0);
  });

  it("maps a refused port to connect_failed", async () => {
    const client = new WinrmClient({
      host: "127.0.0.1",
      port: 1,
      https: false,
      auth: "ntlm",
      username: "u",
      password: "p",
      rejectUnauthorized: true,
      requestTimeoutMs: 2000,
    });
    const error = await client
      .run(ps("x"), { timeoutMs: 2000, maxBytes: 10 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(WinrmTransportError);
    expect((error as WinrmTransportError).code).toBe("connect_failed");
    client.close();
  });
});

describe("SOAP readers", () => {
  it("parses faults and receive replies with any prefix", () => {
    const xml =
      '<s:Envelope xmlns:s="x"><s:Body><s:Fault><s:Reason><s:Text>outer</s:Text></s:Reason><s:Detail><f:WSManFault Code="5" Machine="m"><f:Message>Access is denied. </f:Message></f:WSManFault></s:Detail></s:Fault></s:Body></s:Envelope>';
    expect(parseFault(xml)).toEqual({
      wsmanCode: "5",
      subcode: null,
      message: "Access is denied.",
    });
    const receive = parseReceive(
      `<x:Stream Name="stdout" CommandId="1">${Buffer.from("hi").toString("base64")}</x:Stream><x:Stream Name="stderr" CommandId="1" End="true"/><x:CommandState CommandId="1" State="http://schemas.microsoft.com/wbem/wsman/1/windows/shell/CommandState/Done"><x:ExitCode>3</x:ExitCode></x:CommandState>`,
    );
    expect(receive).toMatchObject({ done: true, exitCode: 3 });
    expect(receive.stdout.toString()).toBe("hi");
    expect(decodeClixml("plain")).toBe("plain");
  });

  it("reads a certificate's signature algorithm from DER", async () => {
    fake = await startFakeWinrm({
      https: true,
      auth: "ntlm",
      username: "u",
      password: "p",
      onCommand: () => ({}),
    });
    const der = new X509Certificate(fake.certPem).raw;
    expect(signatureOidFromDer(der)).toMatch(/^1\.2\.840\.(10045\.4\.3\.\d|113549\.1\.1\.\d+)$/);
  });
});
