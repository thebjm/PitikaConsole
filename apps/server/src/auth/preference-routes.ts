import type { FastifyPluginCallback } from "fastify";
import { eq } from "drizzle-orm";
import {
  API_ROUTES,
  MAX_PREFERENCES_BYTES,
  UpdatePreferencesRequestSchema,
  mergePreferences,
  normalizePreferences,
} from "@pitikaconsole/shared";
import type { UserPreferences } from "@pitikaconsole/shared";
import type { AppContext } from "../context.js";
import { authOf, parse, requireRole } from "../context.js";
import type { Db } from "../db/index.js";
import { userPreferences } from "../db/schema.js";

/** Stored preferences for one user, normalized (defaults for anything missing or invalid). */
export function readPreferences(db: Db, userId: string): UserPreferences {
  const row = db.select().from(userPreferences).where(eq(userPreferences.userId, userId)).get();
  return normalizePreferences(row?.data ?? null);
}

/**
 * GET/PUT /api/v1/me/preferences: the signed-in user's own UI preferences. Every role may read
 * and write its own document; nobody can read another user's. Not audited (UI state only).
 */
export const preferenceRoutes: FastifyPluginCallback<{ ctx: AppContext; now: () => number }> = (
  app,
  { ctx, now },
  done,
) => {
  const signedIn = { preHandler: requireRole(ctx, "viewer") };

  app.get(API_ROUTES.preferences, signedIn, (request): UserPreferences => {
    return readPreferences(ctx.db, authOf(request).user.id);
  });

  app.put(
    API_ROUTES.preferences,
    { ...signedIn, bodyLimit: MAX_PREFERENCES_BYTES },
    (request): UserPreferences => {
      const userId = authOf(request).user.id;
      const update = parse(UpdatePreferencesRequestSchema, request.body);
      const next = mergePreferences(readPreferences(ctx.db, userId), update);
      const updatedAt = new Date(now()).toISOString();
      ctx.db
        .insert(userPreferences)
        .values({ userId, data: next, updatedAt })
        .onConflictDoUpdate({
          target: userPreferences.userId,
          set: { data: next, updatedAt },
        })
        .run();
      return next;
    },
  );

  done();
};
