import { afterEach, describe, expect, it } from "vitest";
import type { FakeSmtp } from "../test/fake-smtp.js";
import { startFakeSmtp } from "../test/fake-smtp.js";
import { SmtpError, buildMessage, dotStuff, sendMail } from "./smtp.js";
import type { SmtpSettings } from "./smtp.js";

let server: FakeSmtp | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function settings(fake: FakeSmtp, overrides: Partial<SmtpSettings> = {}): SmtpSettings {
  return {
    host: "127.0.0.1",
    port: fake.port,
    security: "none",
    verifyCertificate: true,
    username: "",
    password: null,
    timeoutMs: 5000,
    ca: fake.certPem,
    ...overrides,
  };
}

const message = {
  from: "pitika@example.test",
  fromName: "PitikaConsole",
  to: "head@example.test",
  subject: "Hello",
  text: "Line one\n.starts with a dot\nLine three",
};

describe("hand-written SMTP client", () => {
  it("sends over plain SMTP and keeps lines that start with a dot", async () => {
    server = await startFakeSmtp({ mode: "none" });
    await sendMail(settings(server), message);
    expect(server.messages).toHaveLength(1);
    expect(server.messages[0]).toMatchObject({
      from: "pitika@example.test",
      to: "head@example.test",
      secure: false,
    });
    expect(server.messages[0]?.text).toBe("Line one\r\n.starts with a dot\r\nLine three");
  });

  it("upgrades with STARTTLS and signs in with AUTH PLAIN", async () => {
    server = await startFakeSmtp({ mode: "starttls", username: "mailer", password: "s3cret!" });
    await sendMail(
      settings(server, { security: "starttls", username: "mailer", password: "s3cret!" }),
      message,
    );
    expect(server.messages[0]).toMatchObject({ secure: true, username: "mailer" });
  });

  it("uses SMTPS (implicit TLS) with AUTH LOGIN", async () => {
    server = await startFakeSmtp({
      mode: "tls",
      username: "mailer",
      password: "pw",
      authMethods: ["LOGIN"],
    });
    await sendMail(
      settings(server, { security: "tls", username: "mailer", password: "pw" }),
      message,
    );
    expect(server.messages[0]).toMatchObject({ secure: true, username: "mailer" });
  });

  it("rejects an untrusted certificate unless verification is off", async () => {
    server = await startFakeSmtp({ mode: "tls" });
    const untrusted = { ...settings(server, { security: "tls" }) };
    delete untrusted.ca;
    await expect(sendMail(untrusted, message)).rejects.toThrow();
    await sendMail({ ...untrusted, verifyCertificate: false }, message);
    expect(server.messages).toHaveLength(1);
  });

  it("reports a wrong password and a missing STARTTLS clearly", async () => {
    server = await startFakeSmtp({ mode: "starttls", username: "mailer", password: "right" });
    const wrong = sendMail(
      settings(server, { security: "starttls", username: "mailer", password: "wrong" }),
      message,
    );
    await expect(wrong).rejects.toMatchObject({ name: "SmtpError", code: 535 });
    await server.close();
    server = await startFakeSmtp({ mode: "none" });
    await expect(sendMail(settings(server, { security: "starttls" }), message)).rejects.toThrow(
      /STARTTLS/,
    );
  });

  it("refuses bad addresses and strips header injection", async () => {
    server = await startFakeSmtp({ mode: "none" });
    await expect(
      sendMail(settings(server), { ...message, to: "a@b.test\r\nBcc: x@y.test" }),
    ).rejects.toBeInstanceOf(SmtpError);
    const built = buildMessage({ ...message, subject: "Hi\r\nBcc: evil@example.test" });
    expect(built).not.toMatch(/\r\nBcc:/);
    expect(dotStuff(".a\r\n.b")).toBe("..a\r\n..b");
  });
});
