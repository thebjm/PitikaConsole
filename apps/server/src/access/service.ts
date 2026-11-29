import { and, eq, inArray, isNull, or } from "drizzle-orm";
import type { AccessGrant, CreateAccessGrantRequest, Role, UserGroup } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import {
  accessGrants,
  devices,
  groups,
  userGroupMembers,
  userGroups,
  users,
} from "../db/schema.js";
import type { AccessGrantRow, UserGroupRow } from "../db/schema.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import { mappingMatches } from "../auth/ldap.js";

/** The built-in "Everyone" group created by migration 0007. */
export const EVERYONE_GROUP_ID = "00000000-0000-7000-8000-000000000001";

export interface AccessSubject {
  id: string;
  role: Role;
}

/** "all", or the device ids this user may see and open. */
export type DeviceScope = "all" | ReadonlySet<string>;

const CACHE_MS = 2000;

/**
 * Device allocation by user and user group.
 *
 * Admins (the superuser is always an admin) see everything. Operators and viewers see and open
 * only devices granted to them directly, to one of their user groups, or to the built-in
 * "Everyone" group, either one by one, through a device group (including its subgroups), or as
 * "all devices". Upgraded installs start with Everyone → all devices, so nothing changes until an
 * admin removes that grant.
 *
 * Results are cached per user for a moment (status events are filtered per client); every write
 * here clears the cache, and inventory writes call invalidate().
 */
export class AccessService {
  private cache = new Map<
    string,
    { at: number; scope: DeviceScope; groups: ReadonlySet<string> }
  >();

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.cache.clear();
  }

  // ───────────── Effective access ─────────────

  seesEverything(user: AccessSubject): boolean {
    return user.role === "admin";
  }

  private compute(user: AccessSubject): { scope: DeviceScope; groups: ReadonlySet<string> } {
    if (this.seesEverything(user)) return { scope: "all", groups: new Set() };
    const cached = this.cache.get(user.id);
    if (cached !== undefined && this.now() - cached.at < CACHE_MS) return cached;

    const groupIds = this.groupIdsOf(user.id);
    const conditions = [
      and(eq(accessGrants.principalType, "user"), eq(accessGrants.principalId, user.id)),
    ];
    if (groupIds.length > 0) {
      conditions.push(
        and(eq(accessGrants.principalType, "group"), inArray(accessGrants.principalId, groupIds)),
      );
    }
    const grants = this.db
      .select()
      .from(accessGrants)
      .where(or(...conditions))
      .all();

    let scope: DeviceScope;
    const grantedGroups = new Set<string>();
    if (grants.some((g) => g.targetType === "all")) {
      scope = "all";
    } else {
      const ids = new Set<string>();
      const groupTargets: string[] = [];
      for (const grant of grants) {
        if (grant.targetId === null) continue;
        if (grant.targetType === "device") ids.add(grant.targetId);
        else groupTargets.push(grant.targetId);
      }
      for (const id of this.withDescendants(groupTargets)) grantedGroups.add(id);
      if (grantedGroups.size > 0) {
        const rows = this.db
          .select({ id: devices.id })
          .from(devices)
          .where(inArray(devices.groupId, [...grantedGroups]))
          .all();
        for (const row of rows) ids.add(row.id);
      }
      scope = ids;
    }
    const entry = { at: this.now(), scope, groups: grantedGroups };
    this.cache.set(user.id, entry);
    return entry;
  }

  deviceScope(user: AccessSubject): DeviceScope {
    return this.compute(user).scope;
  }

  canAccessDevice(user: AccessSubject, deviceId: string): boolean {
    const scope = this.deviceScope(user);
    return scope === "all" || scope.has(deviceId);
  }

  filterDevices<T extends { id: string }>(user: AccessSubject, items: T[]): T[] {
    const scope = this.deviceScope(user);
    return scope === "all" ? items : items.filter((item) => scope.has(item.id));
  }

  /**
   * Device groups shown to this user: groups they were granted (with subgroups) plus the
   * ancestors of every device they can see, so the tree still shows the path to each device.
   */
  filterGroups<T extends { id: string; parentId: string | null }>(
    user: AccessSubject,
    items: T[],
    visibleDeviceGroupIds: (string | null)[],
  ): T[] {
    const { scope, groups: granted } = this.compute(user);
    if (scope === "all") return items;
    const byId = new Map(items.map((g) => [g.id, g]));
    const keep = new Set<string>(granted);
    for (const start of visibleDeviceGroupIds) {
      let current = start === null ? undefined : byId.get(start);
      while (current !== undefined && !keep.has(current.id)) {
        keep.add(current.id);
        current = current.parentId === null ? undefined : byId.get(current.parentId);
      }
    }
    // Ancestors of granted groups too.
    for (const id of granted) {
      let current = byId.get(id);
      while (current?.parentId != null) {
        keep.add(current.parentId);
        current = byId.get(current.parentId);
      }
    }
    return items.filter((g) => keep.has(g.id));
  }

  /** May this user rename / delete / add into this device group? (granted subtree, or all). */
  canManageGroup(user: AccessSubject, groupId: string): boolean {
    const { scope, groups: granted } = this.compute(user);
    return scope === "all" || granted.has(groupId);
  }

  private withDescendants(roots: string[]): Set<string> {
    const out = new Set<string>();
    if (roots.length === 0) return out;
    const all = this.db.select({ id: groups.id, parentId: groups.parentId }).from(groups).all();
    const children = new Map<string, string[]>();
    for (const g of all) {
      if (g.parentId === null) continue;
      const list = children.get(g.parentId) ?? [];
      list.push(g.id);
      children.set(g.parentId, list);
    }
    const stack = [...roots];
    while (stack.length > 0) {
      const id = stack.pop();
      if (id === undefined || out.has(id)) continue;
      out.add(id);
      stack.push(...(children.get(id) ?? []));
    }
    return out;
  }

  private groupIdsOf(userId: string): string[] {
    const rows = this.db
      .select({ id: userGroupMembers.groupId })
      .from(userGroupMembers)
      .where(eq(userGroupMembers.userId, userId))
      .all()
      .map((r) => r.id);
    const builtin = this.db
      .select({ id: userGroups.id })
      .from(userGroups)
      .where(eq(userGroups.builtin, "everyone"))
      .all()
      .map((r) => r.id);
    return [...new Set([...rows, ...builtin])];
  }

  // ───────────── User groups ─────────────

  private toGroup(row: UserGroupRow, allUserIds?: string[]): UserGroup {
    const memberIds =
      row.builtin === "everyone"
        ? (allUserIds ??
          this.db
            .select({ id: users.id })
            .from(users)
            .all()
            .map((u) => u.id))
        : this.db
            .select({ id: userGroupMembers.userId })
            .from(userGroupMembers)
            .where(eq(userGroupMembers.groupId, row.id))
            .all()
            .map((m) => m.id);
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      builtin: row.builtin,
      ldapGroup: row.ldapGroup,
      memberIds,
      createdAt: row.createdAt,
    };
  }

  listUserGroups(): UserGroup[] {
    const allUserIds = this.db
      .select({ id: users.id })
      .from(users)
      .all()
      .map((u) => u.id);
    return this.db
      .select()
      .from(userGroups)
      .orderBy(userGroups.name)
      .all()
      .map((row) => this.toGroup(row, allUserIds));
  }

  getUserGroup(id: string): UserGroup {
    const row = this.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (row === undefined) throw notFound("No such user group");
    return this.toGroup(row);
  }

  private assertUsers(ids: string[]): void {
    if (ids.length === 0) return;
    const found = this.db
      .select({ id: users.id })
      .from(users)
      .where(inArray(users.id, [...new Set(ids)]))
      .all();
    if (found.length !== new Set(ids).size) throw badRequest("Unknown user in the member list");
  }

  private assertNameFree(name: string, exceptId?: string): void {
    const other = this.db
      .select({ id: userGroups.id, name: userGroups.name })
      .from(userGroups)
      .all()
      .find((g) => g.name.toLowerCase() === name.toLowerCase() && g.id !== exceptId);
    if (other !== undefined) throw conflict("A user group with that name exists", "name_taken");
  }

  createUserGroup(input: {
    name: string;
    description?: string | undefined;
    ldapGroup?: string | null | undefined;
    memberIds?: string[] | undefined;
  }): UserGroup {
    this.assertNameFree(input.name);
    const members = input.memberIds ?? [];
    this.assertUsers(members);
    const id = uuidv7(this.now());
    this.db.transaction((tx) => {
      tx.insert(userGroups)
        .values({
          id,
          name: input.name,
          description: input.description ?? "",
          builtin: null,
          ldapGroup: input.ldapGroup ?? null,
          createdAt: nowIso(this.now()),
        })
        .run();
      for (const userId of new Set(members)) {
        tx.insert(userGroupMembers).values({ groupId: id, userId, source: "manual" }).run();
      }
    });
    this.invalidate();
    return this.getUserGroup(id);
  }

  updateUserGroup(
    id: string,
    patch: {
      name?: string | undefined;
      description?: string | undefined;
      ldapGroup?: string | null | undefined;
      memberIds?: string[] | undefined;
    },
  ): UserGroup {
    const row = this.db.select().from(userGroups).where(eq(userGroups.id, id)).get();
    if (row === undefined) throw notFound("No such user group");
    if (row.builtin !== null && (patch.memberIds !== undefined || patch.ldapGroup !== undefined)) {
      throw badRequest("Everyone always contains every user", "builtin_group");
    }
    if (patch.name !== undefined) this.assertNameFree(patch.name, id);
    if (patch.memberIds !== undefined) this.assertUsers(patch.memberIds);
    this.db.transaction((tx) => {
      const set: Partial<UserGroupRow> = {};
      if (patch.name !== undefined) set.name = patch.name;
      if (patch.description !== undefined) set.description = patch.description;
      if (patch.ldapGroup !== undefined) set.ldapGroup = patch.ldapGroup;
      if (Object.keys(set).length > 0) {
        tx.update(userGroups).set(set).where(eq(userGroups.id, id)).run();
      }
      if (patch.memberIds !== undefined) {
        const wanted = new Set(patch.memberIds);
        const current = tx
          .select()
          .from(userGroupMembers)
          .where(eq(userGroupMembers.groupId, id))
          .all();
        for (const member of current) {
          if (!wanted.has(member.userId)) {
            tx.delete(userGroupMembers)
              .where(
                and(eq(userGroupMembers.groupId, id), eq(userGroupMembers.userId, member.userId)),
              )
              .run();
          }
        }
        const have = new Set(current.map((m) => m.userId));
        for (const userId of wanted) {
          if (!have.has(userId)) {
            tx.insert(userGroupMembers).values({ groupId: id, userId, source: "manual" }).run();
          }
        }
      }
    });
    this.invalidate();
    return this.getUserGroup(id);
  }

  deleteUserGroup(id: string): UserGroup {
    const group = this.getUserGroup(id);
    if (group.builtin !== null) {
      throw badRequest("Everyone is built in. Remove its access grants instead.", "builtin_group");
    }
    this.db.transaction((tx) => {
      tx.delete(accessGrants)
        .where(and(eq(accessGrants.principalType, "group"), eq(accessGrants.principalId, id)))
        .run();
      tx.delete(userGroups).where(eq(userGroups.id, id)).run();
    });
    this.invalidate();
    return group;
  }

  /**
   * AD/LDAP sign-in: add the user to every user group mapped to one of their directory groups,
   * and remove them from mapped groups they were synced into but are no longer in. Manual
   * memberships are never touched.
   */
  syncDirectoryGroups(
    userId: string,
    directoryGroups: string[],
  ): { added: string[]; removed: string[] } {
    const mapped = this.db
      .select()
      .from(userGroups)
      .all()
      .filter((g) => g.ldapGroup !== null && g.builtin === null);
    const added: string[] = [];
    const removed: string[] = [];
    if (mapped.length === 0) return { added, removed };
    const memberships = new Map(
      this.db
        .select()
        .from(userGroupMembers)
        .where(eq(userGroupMembers.userId, userId))
        .all()
        .map((m) => [m.groupId, m.source]),
    );
    this.db.transaction((tx) => {
      for (const group of mapped) {
        const member = mappingMatches(
          { group: group.ldapGroup ?? "", role: "viewer" },
          directoryGroups,
        );
        const current = memberships.get(group.id);
        if (member && current === undefined) {
          tx.insert(userGroupMembers).values({ groupId: group.id, userId, source: "ldap" }).run();
          added.push(group.name);
        } else if (!member && current === "ldap") {
          tx.delete(userGroupMembers)
            .where(and(eq(userGroupMembers.groupId, group.id), eq(userGroupMembers.userId, userId)))
            .run();
          removed.push(group.name);
        }
      }
    });
    if (added.length > 0 || removed.length > 0) this.invalidate();
    return { added, removed };
  }

  // ───────────── Grants ─────────────

  private toGrant(row: AccessGrantRow): AccessGrant {
    return {
      id: row.id,
      principalType: row.principalType,
      principalId: row.principalId,
      targetType: row.targetType,
      targetId: row.targetId,
      createdAt: row.createdAt,
      createdBy: row.createdBy,
    };
  }

  listGrants(): AccessGrant[] {
    return this.db
      .select()
      .from(accessGrants)
      .orderBy(accessGrants.createdAt)
      .all()
      .map((r) => this.toGrant(r));
  }

  getGrant(id: string): AccessGrant {
    const row = this.db.select().from(accessGrants).where(eq(accessGrants.id, id)).get();
    if (row === undefined) throw notFound("No such access grant");
    return this.toGrant(row);
  }

  createGrant(input: CreateAccessGrantRequest, createdBy: string | null): AccessGrant {
    const targetId = input.targetType === "all" ? null : (input.targetId ?? null);
    if (input.principalType === "user") {
      if (
        this.db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, input.principalId))
          .get() === undefined
      )
        throw badRequest("No such user");
    } else if (
      this.db
        .select({ id: userGroups.id })
        .from(userGroups)
        .where(eq(userGroups.id, input.principalId))
        .get() === undefined
    ) {
      throw badRequest("No such user group");
    }
    if (input.targetType === "device") {
      if (
        targetId === null ||
        this.db.select({ id: devices.id }).from(devices).where(eq(devices.id, targetId)).get() ===
          undefined
      )
        throw badRequest("No such device");
    } else if (input.targetType === "device_group") {
      if (
        targetId === null ||
        this.db.select({ id: groups.id }).from(groups).where(eq(groups.id, targetId)).get() ===
          undefined
      )
        throw badRequest("No such device group");
    }
    const existing = this.db
      .select()
      .from(accessGrants)
      .where(
        and(
          eq(accessGrants.principalType, input.principalType),
          eq(accessGrants.principalId, input.principalId),
          eq(accessGrants.targetType, input.targetType),
          targetId === null ? isNull(accessGrants.targetId) : eq(accessGrants.targetId, targetId),
        ),
      )
      .get();
    if (existing !== undefined) return this.toGrant(existing);
    const row: AccessGrantRow = {
      id: uuidv7(this.now()),
      principalType: input.principalType,
      principalId: input.principalId,
      targetType: input.targetType,
      targetId,
      createdAt: nowIso(this.now()),
      createdBy,
    };
    this.db.insert(accessGrants).values(row).run();
    this.invalidate();
    return this.toGrant(row);
  }

  deleteGrant(id: string): AccessGrant {
    const grant = this.getGrant(id);
    this.db.delete(accessGrants).where(eq(accessGrants.id, id)).run();
    this.invalidate();
    return grant;
  }

  /** An operator who creates or imports a device keeps access to it. */
  grantCreator(
    user: AccessSubject & { username: string },
    target: { device?: string; deviceGroup?: string },
  ): void {
    if (this.seesEverything(user)) return;
    if (target.device !== undefined && !this.canAccessDevice(user, target.device)) {
      this.createGrant(
        {
          principalType: "user",
          principalId: user.id,
          targetType: "device",
          targetId: target.device,
        },
        user.username,
      );
    }
    if (target.deviceGroup !== undefined && !this.canManageGroup(user, target.deviceGroup)) {
      this.createGrant(
        {
          principalType: "user",
          principalId: user.id,
          targetType: "device_group",
          targetId: target.deviceGroup,
        },
        user.username,
      );
    }
    this.invalidate();
  }

  /** Remove grants pointing at a deleted device or device group. */
  forgetTarget(type: "device" | "device_group", id: string): void {
    this.db
      .delete(accessGrants)
      .where(and(eq(accessGrants.targetType, type), eq(accessGrants.targetId, id)))
      .run();
    this.invalidate();
  }
}
