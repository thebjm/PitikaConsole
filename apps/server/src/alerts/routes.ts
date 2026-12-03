import type { FastifyPluginCallback } from "fastify";
import { z } from "zod";
import {
  API_ROUTES,
  IdSchema,
  IgnoreAlertRequestSchema,
  MarkNotificationsReadRequestSchema,
  UpdateAlertSettingsRequestSchema,
} from "@pitikaconsole/shared";
import type { AlertIgnore, AlertSettingsResponse, NotificationList } from "@pitikaconsole/shared";
import { assertDeviceAccess, subjectOf } from "../access/routes.js";
import type { AppContext } from "../context.js";
import { auditFor, authOf, parse, requireRole } from "../context.js";

const IdParams = z.object({ id: IdSchema });

/**
 * Notifications (everyone, for the devices they can see), Ignore (operators and admins, on
 * devices they can see), the ignored list and Resume (admins), and the alert e-mail settings
 * (admins). Ignore, Resume and settings changes are audited.
 */
export const alertRoutes: FastifyPluginCallback<{ ctx: AppContext }> = (app, { ctx }, done) => {
  const viewer = { preHandler: requireRole(ctx, "viewer") };
  const operator = { preHandler: requireRole(ctx, "operator") };
  const admin = { preHandler: requireRole(ctx, "admin") };

  app.get(API_ROUTES.notifications, viewer, (request): NotificationList =>
    ctx.alerts.list({ id: authOf(request).user.id }),
  );

  app.post(API_ROUTES.notificationsRead, viewer, (request): NotificationList => {
    const body = parse(MarkNotificationsReadRequestSchema, request.body);
    return ctx.alerts.markRead({ id: authOf(request).user.id }, body);
  });

  app.post(API_ROUTES.alertIgnores, operator, (request, reply) => {
    const body = parse(IgnoreAlertRequestSchema, request.body);
    assertDeviceAccess(ctx, request, body.deviceId);
    const subject = subjectOf(request);
    const { ignore, created } = ctx.alerts.ignore(subject, body.deviceId, body.connectionId);
    if (created) {
      auditFor(
        ctx,
        request,
      )({
        action: "alerts.ignore",
        result: "success",
        deviceId: ignore.deviceId,
        target: `device:${ignore.deviceId}`,
        detail: {
          device: ignore.deviceName,
          service: ignore.serviceLabel ?? "whole device",
          ...(ignore.connectionId === null ? {} : { connectionId: ignore.connectionId }),
        },
      });
      ctx.monitor.refresh(ignore.deviceId);
      ctx.notifyAlertsChanged([ignore.deviceId]);
    }
    return reply.code(created ? 201 : 200).send(ignore);
  });

  app.get(API_ROUTES.alertIgnores, admin, (): { items: AlertIgnore[] } => ({
    items: ctx.alerts.listIgnores(),
  }));

  app.delete(`${API_ROUTES.alertIgnores}/:id`, admin, (request, reply) => {
    const { id } = parse(IdParams, request.params);
    const resumed = ctx.alerts.resume(id);
    auditFor(
      ctx,
      request,
    )({
      action: "alerts.resume",
      result: "success",
      deviceId: resumed.deviceId,
      target: `device:${resumed.deviceId}`,
      detail: {
        device: resumed.deviceName,
        service: resumed.serviceLabel ?? "whole device",
        ignoredBy: resumed.ignoredBy,
        ignoredAt: resumed.ignoredAt,
      },
    });
    ctx.monitor.refresh(resumed.deviceId);
    ctx.notifyAlertsChanged([resumed.deviceId]);
    return reply.code(204).send();
  });

  app.get(API_ROUTES.alertSettings, admin, (): AlertSettingsResponse =>
    ctx.alerts.settingsResponse(),
  );

  app.put(API_ROUTES.alertSettings, admin, (request): AlertSettingsResponse => {
    const body = parse(UpdateAlertSettingsRequestSchema, request.body);
    const changed = ctx.alerts.updateEmailSettings(body.email, authOf(request).user.id);
    if (changed.length > 0) {
      const after = ctx.alerts.settingsResponse();
      auditFor(
        ctx,
        request,
      )({
        action: "settings.alerts.update",
        result: "success",
        target: "settings:alerts",
        detail: {
          changed,
          emailEnabled: after.email.enabled,
          recipients: after.recipients.length,
        },
      });
      return after;
    }
    return ctx.alerts.settingsResponse();
  });

  done();
};
