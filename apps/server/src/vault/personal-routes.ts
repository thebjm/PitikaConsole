import type { FastifyPluginCallback, preHandlerAsyncHookHandler } from "fastify";
import {
  API_ROUTES,
  ConnectionSignInRequestSchema,
  CreatePersonalCredentialRequestSchema,
  IdSchema,
  PersonalConnectionLoginSchema,
  UpdatePersonalCredentialRequestSchema,
} from "@pitikaconsole/shared";
import type { PersonalCredential } from "@pitikaconsole/shared";
import { z } from "zod";
import { assertConnectionAccess } from "../access/routes.js";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole, signInActorOf } from "../context.js";
import { HttpError, badRequest } from "../lib/errors.js";

const IdParams = z.object({ id: IdSchema });

export const PERSONAL_VAULT_LOCKED_MESSAGE =
  "Unlock the vault to see or manage your own credentials.";

/**
 * "My credentials": each user's own personal vault. Only the owner, in their own unlocked session,
 * can add or use these logins; nobody else (the superuser included) can list or read them. Secrets
 * are write-only (never sent back). Audit entries carry labels only.
 */
export const personalRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const viewer = { preHandler: requireRole(ctx, "viewer") };
  /** Listing or changing personal logins needs the personal vault unlocked in this session. */
  // eslint-disable-next-line @typescript-eslint/require-await -- Fastify wants an async hook here.
  const unlocked: preHandlerAsyncHookHandler = async (request) => {
    if (!ctx.vault.isPersonalUnlocked(authOf(request).session.id)) {
      throw new HttpError(423, "vault_locked", PERSONAL_VAULT_LOCKED_MESSAGE);
    }
  };
  const personalOpen = { preHandler: [requireRole(ctx, "viewer"), unlocked] };

  app.get(API_ROUTES.personalCredentials, personalOpen, (request) => ({
    items: ctx.personal.list(authOf(request).user.id),
  }));

  app.post(API_ROUTES.personalCredentials, personalOpen, (request, reply): PersonalCredential => {
    const auth = authOf(request);
    const body = parse(CreatePersonalCredentialRequestSchema, request.body);
    const created = ctx.personal.create(auth.session.id, auth.user.id, {
      label: body.label,
      username: body.username,
      secretType: body.secretType,
      secret: body.secret,
      passphrase: body.passphrase,
    });
    auditFor(
      ctx,
      request,
    )({
      action: "personal_credential.create",
      result: "success",
      detail: { label: created.label, secretType: created.secretType },
    });
    void reply.code(201);
    return created;
  });

  app.patch(
    `${API_ROUTES.personalCredentials}/:id`,
    personalOpen,
    (request): PersonalCredential => {
      const auth = authOf(request);
      const { id } = parse(IdParams, request.params);
      const body = parse(UpdatePersonalCredentialRequestSchema, request.body);
      const updated = ctx.personal.update(auth.session.id, auth.user.id, id, body);
      auditFor(
        ctx,
        request,
      )({
        action: "personal_credential.update",
        result: "success",
        detail: {
          label: updated.label,
          fields: Object.keys(body).filter((key) => body[key as keyof typeof body] !== undefined),
        },
      });
      return updated;
    },
  );

  app.delete(`${API_ROUTES.personalCredentials}/:id`, personalOpen, (request, reply) => {
    const auth = authOf(request);
    const { id } = parse(IdParams, request.params);
    const removed = ctx.personal.delete(auth.user.id, id);
    auditFor(
      ctx,
      request,
    )({
      action: "personal_credential.delete",
      result: "success",
      detail: { label: removed.label },
    });
    return reply.code(204).send();
  });

  app.get(API_ROUTES.personalConnectionLogins, viewer, (request) => ({
    items: ctx.personal.connectionLogins(authOf(request).user.id),
  }));

  /** Remember (or forget, credentialId null) which personal login a connection uses. */
  app.put(API_ROUTES.personalConnectionLogins, viewer, (request, reply) => {
    const auth = authOf(request);
    const body = parse(PersonalConnectionLoginSchema, request.body);
    assertConnectionAccess(ctx, request, body.connectionId);
    ctx.personal.setConnectionLogin(auth.user.id, body.connectionId, body.credentialId);
    ctx.signin.clearPanelLogin(auth.session.id, body.connectionId);
    return reply.code(204).send();
  });

  /**
   * Service panels on "Ask every time" / "AD password" connections: the login typed in is kept in
   * server memory for this browser session (never on disk) until sign-out or until it is cleared.
   */
  app.post(`${API_ROUTES.connectionSignIn}/:id`, viewer, (request, reply) => {
    const auth = authOf(request);
    const { id } = parse(IdParams, request.params);
    assertConnectionAccess(ctx, request, id);
    const connection = ctx.inventory.getConnection(id);
    if (connection.signIn === "shared") {
      throw badRequest("This connection signs in with its shared credential", "not_needed");
    }
    const body = parse(ConnectionSignInRequestSchema, request.body);
    const actor = signInActorOf(request);
    const credentialId = ctx.signinResolver.resolve(actor, connection, {
      login: { username: body.username, password: body.password },
    });
    if (credentialId !== null) ctx.signin.setPanelLogin(auth.session.id, id, credentialId);
    return reply.code(204).send();
  });

  app.delete(`${API_ROUTES.connectionSignIn}/:id`, viewer, (request, reply) => {
    const auth = authOf(request);
    const { id } = parse(IdParams, request.params);
    ctx.signin.clearPanelLogin(auth.session.id, id);
    return reply.code(204).send();
  });

  done();
};
