import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import {
  ConnectionInputSchema,
  ConnectionOptionsSchemas,
  defaultPort,
  parseConnectionOptions,
  resolveWebTarget,
  serviceName,
  PITIKA_ENGINE_PROTOCOLS,
  pitikaBlocker,
  withDefaultEngine,
} from "@pitikaconsole/shared";
import type {
  Connection,
  Credential,
  Device,
  EngineChoice,
  Group,
  ParsedConnectionInput,
  Protocol,
  SecretType,
  UpdateConnectionRequest,
} from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { connections, credentials, devices, groups } from "../db/schema.js";
import type { ConnectionRow, CredentialRow, DeviceRow, GroupRow } from "../db/schema.js";
import { badRequest, conflict, notFound } from "../lib/errors.js";
import { nowIso, uuidv7 } from "../lib/ids.js";
import type { MonitorTarget, ServiceTarget } from "../status/monitor.js";

/** Where the old single-port status check pointed (first connection of a device). */
export interface StatusTarget {
  deviceId: string;
  host: string;
  /** First connection's port; null when the device has no connections (status stays unknown). */
  port: number | null;
}
import type { Vault } from "../vault/vault.js";

export interface DeviceFilter {
  query?: string | undefined;
  tag?: string | undefined;
  group?: string | undefined;
  favorite?: boolean | undefined;
}

export interface DeviceFields {
  name: string;
  host: string;
  tags: string[];
  groupId: string | null;
  osType: DeviceRow["osType"];
  notes: string | null;
  favorite: boolean;
}

export interface CredentialInput {
  label: string;
  username: string | null;
  secretType: SecretType;
  secret: string;
  passphrase?: string | undefined;
}

export interface CredentialPatch {
  label?: string | undefined;
  username?: string | null | undefined;
  secretType?: SecretType | undefined;
  secret?: string | undefined;
  passphrase?: string | null | undefined;
}

export const secretContext = (credentialId: string, field: "secret" | "passphrase") =>
  `credential:${credentialId}:${field}`;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

export function toGroup(row: GroupRow): Group {
  return { id: row.id, name: row.name, parentId: row.parentId, createdAt: row.createdAt };
}

/** See signin/ephemeral.ts. */
export interface EphemeralLookup {
  get(
    id: string,
  ):
    { credential: Credential; reveal(): { secret: string; passphrase: string | null } } | undefined;
  domainFor(id: string): string | null;
}

export function toConnection(row: ConnectionRow): Connection {
  return {
    id: row.id,
    deviceId: row.deviceId,
    protocol: row.protocol,
    port: row.port,
    credentialId: row.credentialId,
    signIn: row.signIn,
    adUsernameFormat: row.adUsernameFormat,
    adDomain: row.adDomain,
    options: row.optionsJson,
    createdAt: row.createdAt,
  };
}

/** Metadata only: the encrypted blobs never leave this module. */
export function toCredential(row: CredentialRow): Credential {
  return {
    id: row.id,
    label: row.label,
    username: row.username,
    secretType: row.secretType,
    hasPassphrase: row.passphraseBlob !== null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Data access for groups, devices, connections and credentials (SQLite via Drizzle). */
export class InventoryRepository {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Engine for NEW Telnet/VNC/RDP connections that do not name one. The app wires this to
   * Settings → PitikaEngine → Default engine for new connections; every create path (Add
   * connection, the API, imports, discovery) goes through createDevice/createConnection.
   * Updates never touch it, so an existing connection without an Engine option stays Classic.
   */
  defaultEngine: () => EngineChoice = () => "classic";

  private newConnectionOptions(input: ParsedConnectionInput): Record<string, unknown> {
    return withDefaultEngine(input.protocol, input.options, this.defaultEngine());
  }

  // ───────────── Groups ─────────────

  listGroups(): Group[] {
    return this.db.select().from(groups).orderBy(asc(groups.name)).all().map(toGroup);
  }

  getGroup(id: string): Group {
    const row = this.db.select().from(groups).where(eq(groups.id, id)).get();
    if (row === undefined) throw notFound("No such group");
    return toGroup(row);
  }

  private assertUniqueSiblingName(name: string, parentId: string | null, exceptId?: string): void {
    const clash = this.db
      .select({ id: groups.id })
      .from(groups)
      .where(
        and(
          parentId === null ? sql`${groups.parentId} IS NULL` : eq(groups.parentId, parentId),
          sql`${groups.name} = ${name} COLLATE NOCASE`,
        ),
      )
      .all()
      .some((row) => row.id !== exceptId);
    if (clash) throw conflict("A group with that name already exists here", "group_exists");
  }

  createGroup(input: { name: string; parentId: string | null }): Group {
    if (input.parentId !== null) this.getGroup(input.parentId);
    this.assertUniqueSiblingName(input.name, input.parentId);
    const row: GroupRow = {
      id: uuidv7(this.now()),
      name: input.name,
      parentId: input.parentId,
      createdAt: nowIso(this.now()),
    };
    this.db.insert(groups).values(row).run();
    return toGroup(row);
  }

  updateGroup(
    id: string,
    patch: { name?: string | undefined; parentId?: string | null | undefined },
  ): Group {
    const current = this.getGroup(id);
    const parentId = patch.parentId === undefined ? current.parentId : patch.parentId;
    const name = patch.name ?? current.name;
    if (parentId !== null) {
      // Walk up from the new parent: reaching this group means the move would create a cycle.
      const all = new Map(this.listGroups().map((g) => [g.id, g]));
      if (!all.has(parentId)) throw notFound("No such parent group");
      for (
        let cursor: string | null = parentId;
        cursor !== null;
        cursor = all.get(cursor)?.parentId ?? null
      ) {
        if (cursor === id) throw badRequest("A group cannot be moved inside itself", "group_cycle");
      }
    }
    this.assertUniqueSiblingName(name, parentId, id);
    this.db.update(groups).set({ name, parentId }).where(eq(groups.id, id)).run();
    return this.getGroup(id);
  }

  deleteGroup(id: string): Group {
    const group = this.getGroup(id);
    const child = this.db
      .select({ id: groups.id })
      .from(groups)
      .where(eq(groups.parentId, id))
      .get();
    const device = this.db
      .select({ id: devices.id })
      .from(devices)
      .where(eq(devices.groupId, id))
      .get();
    if (child !== undefined || device !== undefined) {
      throw conflict("Move or delete the group's devices and sub-groups first", "group_not_empty");
    }
    this.db.delete(groups).where(eq(groups.id, id)).run();
    return group;
  }

  // ───────────── Devices ─────────────

  listDevices(filter: DeviceFilter = {}): Device[] {
    const conditions: SQL[] = [];
    const query = filter.query?.trim();
    if (query !== undefined && query !== "") {
      const pattern = `%${escapeLike(query.toLowerCase())}%`;
      const like = (column: SQL) => sql`lower(${column}) LIKE ${pattern} ESCAPE '\\'`;
      const match = or(
        like(sql`${devices.name}`),
        like(sql`${devices.host}`),
        like(sql`coalesce(${devices.notes}, '')`),
        like(sql`${devices.tags}`),
      );
      if (match !== undefined) conditions.push(match);
    }
    if (filter.tag !== undefined && filter.tag !== "") {
      conditions.push(
        sql`EXISTS (SELECT 1 FROM json_each(${devices.tags}) WHERE json_each.value = ${filter.tag.toLowerCase()})`,
      );
    }
    if (filter.group !== undefined) {
      // A group filter includes devices in every nested sub-group.
      conditions.push(
        sql`${devices.groupId} IN (
          WITH RECURSIVE tree(id) AS (
            SELECT ${filter.group}
            UNION SELECT g.id FROM ${groups} g JOIN tree ON g.parent_id = tree.id
          )
          SELECT id FROM tree
        )`,
      );
    }
    if (filter.favorite !== undefined) conditions.push(eq(devices.favorite, filter.favorite));
    const rows = this.db
      .select()
      .from(devices)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(sql`lower(${devices.name})`))
      .all();
    return this.withConnections(rows);
  }

  /**
   * Devices whose host matches one of the given hosts (case-insensitive), keyed by the lowercased
   * host. Used by discovery to mark addresses already in the inventory.
   */
  devicesByHost(hosts: string[]): Map<string, { id: string; name: string }[]> {
    const wanted = new Set(hosts.map((h) => h.toLowerCase()));
    const result = new Map<string, { id: string; name: string }[]>();
    if (wanted.size === 0) return result;
    const rows = this.db
      .select({ id: devices.id, name: devices.name, host: devices.host })
      .from(devices)
      .all();
    for (const row of rows) {
      const key = row.host.toLowerCase().replace(/\.$/, "");
      if (!wanted.has(key)) continue;
      const list = result.get(key) ?? [];
      list.push({ id: row.id, name: row.name });
      result.set(key, list);
    }
    return result;
  }

  getDevice(id: string): Device {
    const row = this.db.select().from(devices).where(eq(devices.id, id)).get();
    if (row === undefined) throw notFound("No such device");
    const [device] = this.withConnections([row]);
    if (device === undefined) throw notFound("No such device");
    return device;
  }

  private withConnections(rows: DeviceRow[]): Device[] {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const byDevice = new Map<string, Connection[]>();
    const connectionRows = this.db
      .select()
      .from(connections)
      .where(inArray(connections.deviceId, ids))
      .orderBy(asc(connections.createdAt), asc(connections.id))
      .all();
    for (const row of connectionRows) {
      const list = byDevice.get(row.deviceId) ?? [];
      list.push(toConnection(row));
      byDevice.set(row.deviceId, list);
    }
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      host: row.host,
      tags: row.tags,
      groupId: row.groupId,
      osType: row.osType,
      notes: row.notes,
      favorite: row.favorite,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      connections: byDevice.get(row.id) ?? [],
    }));
  }

  private assertGroupExists(groupId: string | null): void {
    if (groupId !== null) this.getGroup(groupId);
  }

  private assertCredentialExists(credentialId: string | null | undefined): void {
    if (credentialId === null || credentialId === undefined) return;
    const found = this.db
      .select({ id: credentials.id })
      .from(credentials)
      .where(eq(credentials.id, credentialId))
      .get();
    if (found === undefined) throw badRequest("Unknown credential", "unknown_credential");
  }

  /** Jump-host credentials live inside SSH options; check they exist too. */
  private assertConnectionReferences(input: ParsedConnectionInput): void {
    this.assertCredentialExists(input.credentialId);
    const jump = input.options.jumpHost as { credentialId?: string } | undefined;
    this.assertCredentialExists(jump?.credentialId);
  }

  createDevice(fields: DeviceFields, connectionInputs: ParsedConnectionInput[]): Device {
    this.assertGroupExists(fields.groupId);
    for (const input of connectionInputs) this.assertConnectionReferences(input);
    const now = this.now();
    const id = uuidv7(now);
    this.db.transaction((tx) => {
      tx.insert(devices)
        .values({ id, ...fields, createdAt: nowIso(now), updatedAt: nowIso(now) })
        .run();
      for (const input of connectionInputs) {
        tx.insert(connections)
          .values({
            id: uuidv7(this.now()),
            deviceId: id,
            protocol: input.protocol,
            port: input.port,
            credentialId: input.credentialId,
            signIn: input.signIn,
            adUsernameFormat: input.adUsernameFormat,
            adDomain: input.adDomain,
            optionsJson: this.newConnectionOptions(input),
            createdAt: nowIso(this.now()),
          })
          .run();
      }
    });
    return this.getDevice(id);
  }

  updateDevice(
    id: string,
    patch: { [K in keyof DeviceFields]?: DeviceFields[K] | undefined },
  ): { device: Device; changed: string[] } {
    this.getDevice(id);
    if (patch.groupId !== undefined) this.assertGroupExists(patch.groupId);
    const changed = Object.entries(patch)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key);
    const set: Partial<DeviceRow> = { updatedAt: nowIso(this.now()) };
    for (const key of changed) Object.assign(set, { [key]: patch[key as keyof DeviceFields] });
    this.db.update(devices).set(set).where(eq(devices.id, id)).run();
    return { device: this.getDevice(id), changed };
  }

  deleteDevice(id: string): Device {
    const device = this.getDevice(id);
    this.db.delete(devices).where(eq(devices.id, id)).run();
    return device;
  }

  private touchDevice(deviceId: string): void {
    this.db
      .update(devices)
      .set({ updatedAt: nowIso(this.now()) })
      .where(eq(devices.id, deviceId))
      .run();
  }

  // ───────────── Connections ─────────────

  getConnection(id: string): Connection {
    const row = this.db.select().from(connections).where(eq(connections.id, id)).get();
    if (row === undefined) throw notFound("No such connection");
    return toConnection(row);
  }

  createConnection(deviceId: string, input: ParsedConnectionInput): Connection {
    this.getDevice(deviceId);
    this.assertConnectionReferences(input);
    const row: ConnectionRow = {
      id: uuidv7(this.now()),
      deviceId,
      protocol: input.protocol,
      port: input.port,
      credentialId: input.credentialId,
      signIn: input.signIn,
      adUsernameFormat: input.adUsernameFormat,
      adDomain: input.adDomain,
      optionsJson: this.newConnectionOptions(input),
      createdAt: nowIso(this.now()),
    };
    this.db.insert(connections).values(row).run();
    this.touchDevice(deviceId);
    return toConnection(row);
  }

  /**
   * Partial update. Options, when given, replace the stored ones as a whole (so a cleared field
   * really goes away); leave `options` out to keep them. Changing the protocol without options
   * resets them, since old ones rarely fit the new protocol.
   */
  updateConnection(
    id: string,
    patch: UpdateConnectionRequest,
    /** Runs on the merged result before anything is written; throw to refuse the change. */
    guard?: (current: Connection, next: ParsedConnectionInput) => void,
  ): Connection {
    const current = this.getConnection(id);
    const protocol: Protocol = patch.protocol ?? current.protocol;
    const protocolChanged = protocol !== current.protocol;
    const mergedOptions = patch.options ?? (protocolChanged ? {} : current.options);
    const parsedOptions = parseConnectionOptions(protocol, mergedOptions);
    if (!parsedOptions.success) {
      const first = parsedOptions.error.issues[0];
      throw badRequest(
        `options.${first?.path.join(".") ?? ""}: ${first?.message ?? "invalid"}`,
        "invalid_options",
      );
    }
    const input = ConnectionInputSchema.parse({
      protocol,
      port:
        patch.port ?? (protocolChanged ? defaultPort(protocol, parsedOptions.data) : current.port),
      credentialId: patch.credentialId === undefined ? current.credentialId : patch.credentialId,
      signIn: patch.signIn ?? current.signIn,
      adUsernameFormat:
        patch.adUsernameFormat === undefined ? current.adUsernameFormat : patch.adUsernameFormat,
      adDomain:
        patch.adDomain === undefined
          ? current.adDomain
          : patch.adDomain === ""
            ? null
            : patch.adDomain,
      options: parsedOptions.data,
    });
    this.assertConnectionReferences(input);
    guard?.(current, input);
    this.db
      .update(connections)
      .set({
        protocol: input.protocol,
        port: input.port,
        credentialId: input.credentialId,
        signIn: input.signIn,
        adUsernameFormat: input.adUsernameFormat,
        adDomain: input.adDomain,
        optionsJson: input.options,
      })
      .where(eq(connections.id, id))
      .run();
    this.touchDevice(current.deviceId);
    return this.getConnection(id);
  }

  /**
   * Superuser/admin bulk action (Settings → PitikaEngine): set Engine = PitikaEngine on every
   * Telnet/VNC/RDP connection that is still on Classic (no Engine option, or "classic").
   * Connections PitikaEngine cannot open as they are (Security mode "RDP") are left alone and
   * counted as skipped. apply=false only counts. Only runs when an admin confirms it.
   */
  switchConnectionsToPitika(apply: boolean): {
    switched: number;
    skipped: number;
    deviceIds: string[];
  } {
    const rows = this.db
      .select()
      .from(connections)
      .where(inArray(connections.protocol, [...PITIKA_ENGINE_PROTOCOLS]))
      .all();
    let switched = 0;
    let skipped = 0;
    const deviceIds = new Set<string>();
    const updates: { id: string; options: Record<string, unknown> }[] = [];
    for (const row of rows) {
      const options = row.optionsJson;
      if (options.engine === "pitika") continue;
      if (pitikaBlocker(row.protocol, options) !== null) {
        skipped += 1;
        continue;
      }
      switched += 1;
      deviceIds.add(row.deviceId);
      updates.push({ id: row.id, options: { ...options, engine: "pitika" } });
    }
    if (apply && updates.length > 0) {
      const now = nowIso(this.now());
      this.db.transaction((tx) => {
        for (const update of updates) {
          tx.update(connections)
            .set({ optionsJson: update.options })
            .where(eq(connections.id, update.id))
            .run();
        }
        tx.update(devices)
          .set({ updatedAt: now })
          .where(inArray(devices.id, [...deviceIds]))
          .run();
      });
    }
    return { switched, skipped, deviceIds: [...deviceIds] };
  }

  deleteConnection(id: string): Connection {
    const connection = this.getConnection(id);
    this.db.delete(connections).where(eq(connections.id, id)).run();
    this.touchDevice(connection.deviceId);
    return connection;
  }

  // ───────────── Credentials ─────────────

  listCredentials(): Credential[] {
    return this.db
      .select()
      .from(credentials)
      .orderBy(asc(sql`lower(${credentials.label})`))
      .all()
      .map(toCredential);
  }

  private credentialRow(id: string): CredentialRow {
    const row = this.db.select().from(credentials).where(eq(credentials.id, id)).get();
    if (row === undefined) throw notFound("No such credential");
    return row;
  }

  getCredential(id: string): Credential {
    const ephemeral = this.ephemeral?.get(id);
    if (ephemeral !== undefined) return ephemeral.credential;
    return toCredential(this.credentialRow(id));
  }

  /**
   * In-memory logins for one connection attempt ("ad", "personal", "ask" sign-in), looked up by
   * the same id-based calls the session managers already use for saved credentials.
   */
  ephemeral: EphemeralLookup | null = null;

  credentialDomain(id: string): string | null {
    return this.ephemeral?.domainFor(id) ?? null;
  }

  /** Encrypts with the vault; throws VaultLockedError when locked. */
  createCredential(input: CredentialInput, vault: Vault): Credential {
    const id = uuidv7(this.now());
    const now = nowIso(this.now());
    const row: CredentialRow = {
      id,
      label: input.label,
      username: input.username,
      secretType: input.secretType,
      secretBlob: vault.encrypt(input.secret, secretContext(id, "secret")),
      passphraseBlob:
        input.passphrase === undefined
          ? null
          : vault.encrypt(input.passphrase, secretContext(id, "passphrase")),
      createdAt: now,
      updatedAt: now,
    };
    this.db.insert(credentials).values(row).run();
    return toCredential(row);
  }

  updateCredential(
    id: string,
    patch: CredentialPatch,
    vault: Vault,
  ): { credential: Credential; changed: string[] } {
    const current = this.credentialRow(id);
    const set: Partial<CredentialRow> = { updatedAt: nowIso(this.now()) };
    const changed: string[] = [];
    if (patch.label !== undefined) {
      set.label = patch.label;
      changed.push("label");
    }
    if (patch.username !== undefined) {
      set.username = patch.username;
      changed.push("username");
    }
    if (patch.secretType !== undefined) {
      set.secretType = patch.secretType;
      changed.push("secretType");
    }
    if (patch.secret !== undefined) {
      set.secretBlob = vault.encrypt(patch.secret, secretContext(id, "secret"));
      changed.push("secret");
    }
    if (patch.passphrase !== undefined) {
      set.passphraseBlob =
        patch.passphrase === null
          ? null
          : vault.encrypt(patch.passphrase, secretContext(id, "passphrase"));
      changed.push("passphrase");
    }
    const finalType = set.secretType ?? current.secretType;
    const finalPassphrase =
      set.passphraseBlob === undefined ? current.passphraseBlob : set.passphraseBlob;
    if (finalType !== "key" && finalPassphrase !== null) {
      throw badRequest("A passphrase only applies to private keys", "invalid_passphrase");
    }
    this.db.update(credentials).set(set).where(eq(credentials.id, id)).run();
    return { credential: this.getCredential(id), changed };
  }

  deleteCredential(id: string): Credential {
    const credential = this.getCredential(id);
    this.db.delete(credentials).where(eq(credentials.id, id)).run();
    return credential;
  }

  /**
   * Decrypt a credential's secret for server-side use only (SSH, engine handshakes from Phase 2).
   * The result must never be sent to a client or logged.
   */
  revealSecretForServerUse(
    id: string,
    vault: Vault,
  ): { secret: string; passphrase: string | null } {
    const ephemeral = this.ephemeral?.get(id);
    if (ephemeral !== undefined) return ephemeral.reveal();
    const row = this.credentialRow(id);
    return {
      secret: vault.decrypt(row.secretBlob, secretContext(id, "secret")),
      passphrase:
        row.passphraseBlob === null
          ? null
          : vault.decrypt(row.passphraseBlob, secretContext(id, "passphrase")),
    };
  }

  // ───────────── Status & export ─────────────

  /** Every connection of every device, as a service to check (web: its own host and port). */
  monitorTargets(): MonitorTarget[] {
    const rows = this.db
      .select({ id: devices.id, name: devices.name, host: devices.host })
      .from(devices)
      .all();
    const byDevice = new Map<string, ServiceTarget[]>(rows.map((row) => [row.id, []]));
    const hosts = new Map(rows.map((row) => [row.id, row.host]));
    const connectionRows = this.db
      .select({
        id: connections.id,
        deviceId: connections.deviceId,
        protocol: connections.protocol,
        port: connections.port,
        options: connections.optionsJson,
      })
      .from(connections)
      .orderBy(asc(connections.createdAt), asc(connections.id))
      .all();
    for (const row of connectionRows) {
      const list = byDevice.get(row.deviceId);
      const deviceHost = hosts.get(row.deviceId);
      if (list === undefined || deviceHost === undefined) continue;
      let host = deviceHost;
      let port = row.port;
      let label = serviceName(row.protocol);
      if (row.protocol === "docker") {
        // Docker over SSH has no port of its own: it is reachable when the SSH login it uses is.
        const options = ConnectionOptionsSchemas.docker.safeParse(row.options);
        const mode = options.success ? options.data.mode : "ssh";
        if (mode === "ssh") {
          const wanted = options.success ? options.data.sshConnectionId : undefined;
          const ssh = connectionRows.find(
            (c) =>
              c.deviceId === row.deviceId &&
              c.protocol === "ssh" &&
              (wanted === undefined || c.id === wanted),
          );
          if (ssh === undefined) continue;
          port = ssh.port;
        }
      }
      if (row.protocol === "web") {
        const resolved = resolveWebTarget(row, deviceHost);
        if ("error" in resolved) continue;
        host = resolved.target.host;
        port = resolved.target.port;
        label = serviceName("web", resolved.target.scheme);
      }
      list.push({ connectionId: row.id, protocol: row.protocol, host, port, label });
    }
    return rows.map((row) => {
      const services = byDevice.get(row.id) ?? [];
      // Two RDPs on one device: "RDP :3389" and "RDP :3390".
      const counts = new Map<string, number>();
      for (const s of services) counts.set(s.label, (counts.get(s.label) ?? 0) + 1);
      return {
        deviceId: row.id,
        name: row.name,
        services: services.map((s) =>
          (counts.get(s.label) ?? 0) > 1 ? { ...s, label: `${s.label} :${String(s.port)}` } : s,
        ),
      };
    });
  }

  statusTargets(): StatusTarget[] {
    const rows = this.db.select({ id: devices.id, host: devices.host }).from(devices).all();
    const first = new Map<string, { host: string | null; port: number }>();
    const hosts = new Map(rows.map((row) => [row.id, row.host]));
    const connectionRows = this.db
      .select({
        deviceId: connections.deviceId,
        protocol: connections.protocol,
        port: connections.port,
        options: connections.optionsJson,
      })
      .from(connections)
      .orderBy(asc(connections.createdAt), asc(connections.id))
      .all();
    for (const row of connectionRows) {
      if (first.has(row.deviceId)) continue;
      if (row.protocol === "web") {
        // Probe the web target itself (its host may differ from the device's).
        const resolved = resolveWebTarget(row, hosts.get(row.deviceId) ?? "");
        if (!("error" in resolved)) {
          first.set(row.deviceId, { host: resolved.target.host, port: resolved.target.port });
          continue;
        }
      }
      first.set(row.deviceId, { host: null, port: row.port });
    }
    return rows.map((row) => {
      const target = first.get(row.id);
      return {
        deviceId: row.id,
        host: target?.host ?? row.host,
        port: target?.port ?? null,
      };
    });
  }
}
