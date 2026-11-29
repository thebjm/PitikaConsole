import type { FastifyPluginCallback } from "fastify";
import {
  API_ROUTES,
  LdapTestRequestSchema,
  LdapUserTestRequestSchema,
  UpdateLdapSettingsRequestSchema,
  UploadCertificateRequestSchema,
  ldapConfigProblems,
} from "@pitikaconsole/shared";
import type { LdapSettingsResponse, LdapTestResult, TlsStatus } from "@pitikaconsole/shared";
import { ZodError } from "zod";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";
import { badRequest } from "../lib/errors.js";

/** Admin-only Settings sections: AD/LDAP sign-in and the HTTPS certificate. */
export const adminSettingsRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (
  app,
  { ctx },
  done,
) => {
  const admin = { preHandler: requireRole(ctx, "admin") };
  // Tests contact the directory, so they share the login rate limit.
  const limited = {
    ...admin,
    config: { rateLimit: { max: ctx.config.loginRateLimitPerMinute, timeWindow: "1 minute" } },
  };

  const overrides = (body: { config?: object | undefined; bindPassword?: string | undefined }) => {
    try {
      return ctx.directory.withOverrides(body.config, body.bindPassword);
    } catch (error) {
      if (error instanceof ZodError) {
        throw badRequest(error.issues.map((i) => i.message).join("; "), "invalid_settings");
      }
      throw error;
    }
  };

  // ───────────── AD / LDAP ─────────────

  app.get(API_ROUTES.ldap, admin, (): LdapSettingsResponse => ctx.directory.response());

  app.put(API_ROUTES.ldap, admin, (request): LdapSettingsResponse => {
    const body = parse(UpdateLdapSettingsRequestSchema, request.body);
    const merged = overrides({ config: body.config });
    const problems = ldapConfigProblems(merged.config);
    if (problems.length > 0) throw badRequest(problems.join("; "), "invalid_settings");
    const changed = ctx.directory.update(body.config, body.bindPassword, authOf(request).user.id);
    const { config } = ctx.directory.response();
    auditFor(
      ctx,
      request,
    )({
      action: "settings.ldap.update",
      result: "success",
      target: "settings:ldap",
      // Field names and non-secret values only; never the bind password.
      detail: {
        changed,
        enabled: config.enabled,
        url: config.url,
        startTls: config.startTls,
        verifyCertificate: config.verifyCertificate,
        mappings: config.groupMappings.length,
      },
    });
    return ctx.directory.response();
  });

  app.post(API_ROUTES.ldapTest, limited, async (request): Promise<LdapTestResult> => {
    const body = parse(LdapTestRequestSchema, request.body);
    const result = await ctx.directory.testConnection(overrides(body));
    auditFor(
      ctx,
      request,
    )({
      action: "settings.ldap.test",
      result: result.ok ? "success" : "failure",
      target: "settings:ldap",
      detail: { message: result.message.slice(0, 200) },
    });
    return result;
  });

  app.post(API_ROUTES.ldapTestUser, limited, async (request): Promise<LdapTestResult> => {
    const body = parse(LdapUserTestRequestSchema, request.body);
    const result = await ctx.directory.testUser(overrides(body), body.username, body.password);
    auditFor(
      ctx,
      request,
    )({
      action: "settings.ldap.test_user",
      result: result.ok ? "success" : "failure",
      target: "settings:ldap",
      detail: {
        username: body.username.slice(0, 64),
        role: result.user?.role ?? null,
        message: result.message.slice(0, 200),
      },
    });
    return result;
  });

  // ───────────── HTTPS certificate ─────────────

  app.get(API_ROUTES.tls, admin, (): TlsStatus => ctx.tls.status());

  app.put(
    API_ROUTES.tlsCertificate,
    { ...admin, bodyLimit: 2 * 1024 * 1024 },
    async (request): Promise<TlsStatus> => {
      const body = parse(UploadCertificateRequestSchema, request.body);
      const audit = auditFor(ctx, request);
      try {
        const info = await ctx.tls.upload(body);
        audit({
          action: "settings.tls.upload",
          result: "success",
          target: "settings:tls",
          detail: {
            format: info.format,
            subject: info.subject,
            sans: info.sans.slice(0, 20),
            validTo: info.validTo,
            fingerprintSha256: info.fingerprintSha256,
            appliedLive: ctx.tls.enabled,
          },
        });
      } catch (error) {
        audit({
          action: "settings.tls.upload",
          result: "failure",
          target: "settings:tls",
          detail: { reason: error instanceof Error ? error.message.slice(0, 200) : "error" },
        });
        throw error;
      }
      return ctx.tls.status();
    },
  );

  app.post(API_ROUTES.tlsSelfSigned, admin, (request): TlsStatus => {
    const info = ctx.tls.regenerate();
    auditFor(
      ctx,
      request,
    )({
      action: "settings.tls.self_signed",
      result: "success",
      target: "settings:tls",
      detail: { sans: info.sans, validTo: info.validTo, fingerprintSha256: info.fingerprintSha256 },
    });
    return ctx.tls.status();
  });

  // Public on purpose: the certificate is sent to every browser in the TLS handshake anyway, and
  // people need it on a phone or PC before they can trust the server.
  app.get(API_ROUTES.tlsCertificateDownload, (_request, reply) => {
    const pem = ctx.tls.certificatePem();
    if (pem === null) {
      return reply.code(404).send({ error: { code: "not_found", message: "No certificate" } });
    }
    return reply
      .header("content-type", "application/x-pem-file")
      .header("content-disposition", 'attachment; filename="pitikaconsole.crt"')
      .header("cache-control", "no-store")
      .send(pem);
  });

  done();
};
