import {
  ConnectionInputSchema,
  CreateDeviceRequestSchema,
  HostSchema,
  ImportCandidateSchema,
  TagSchema,
  importIdentity,
  portableOptions,
} from "@pitikaconsole/shared";
import type {
  ImportCandidate,
  ImportCommitResponse,
  ImportPreviewResponse,
  ImportPreviewRow,
  ImportSource,
} from "@pitikaconsole/shared";
import type { InventoryRepository } from "../inventory/repository.js";
import type { ParseResult, ParsedCandidate } from "./parsers.js";

/** Protocols whose connections can use a saved credential. */
const CREDENTIAL_PROTOCOLS = new Set(["ssh", "rdp", "vnc", "telnet", "winrm", "docker", "web"]);

function issueText(path: PropertyKey[], message: string): string {
  return path.length > 0 ? `${path.map(String).join(".")}: ${message}` : message;
}

/** Everything that would stop this candidate from being created, plus non-blocking notes. */
export function checkCandidate(candidate: ImportCandidate): {
  errors: string[];
  warnings: string[];
  tags: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!HostSchema.safeParse(candidate.host).success) {
    errors.push(`"${candidate.host}" is not a valid hostname or IP address`);
  }
  const tags: string[] = [];
  for (const tag of candidate.tags) {
    const parsed = TagSchema.safeParse(tag);
    if (parsed.success) tags.push(parsed.data);
    else warnings.push(`tag "${tag}" dropped (letters, digits and . _ : / - only)`);
  }
  candidate.connections.forEach((connection, index) => {
    const parsed = ConnectionInputSchema.safeParse({
      protocol: connection.protocol,
      ...(connection.port === null ? {} : { port: connection.port }),
      credentialId: connection.credentialId,
      options: portableOptions(connection.protocol, connection.options),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      errors.push(
        `connection ${String(index + 1)} (${connection.protocol}): ${issueText(issue?.path ?? [], issue?.message ?? "invalid")}`,
      );
    }
  });
  return { errors, warnings, tags };
}

function existingIdentities(repo: InventoryRepository): Map<string, { id: string; name: string }> {
  const map = new Map<string, { id: string; name: string }>();
  for (const device of repo.listDevices()) {
    map.set(importIdentity(device.name, device.host), { id: device.id, name: device.name });
  }
  return map;
}

/**
 * Turn parsed files into preview rows: schema check, connection option check, de-duplication
 * (against the inventory and inside the import, by host + name) and credential suggestions (an
 * existing credential whose username matches, when exactly one does). Writes nothing.
 */
export function buildPreview(
  format: ImportPreviewResponse["format"],
  parsed: ParseResult,
  repo: InventoryRepository,
  /** False for people without shared vault access: no shared credential suggestions. */
  suggestCredentials = true,
): ImportPreviewResponse {
  const existing = existingIdentities(repo);
  const byUsername = new Map<string, string[]>();
  for (const credential of suggestCredentials ? repo.listCredentials() : []) {
    if (credential.username === null) continue;
    const key = credential.username.toLowerCase();
    byUsername.set(key, [...(byUsername.get(key) ?? []), credential.id]);
  }
  const seen = new Set<string>();
  const rows: ImportPreviewRow[] = parsed.candidates.map((raw: ParsedCandidate, index) => {
    const { errors: parseErrors = [], warnings: parseWarnings = [], ...input } = raw;
    const result = ImportCandidateSchema.safeParse({
      ...input,
      name: input.name.trim() === "" ? input.host || "(unnamed)" : input.name,
    });
    const errors = [...parseErrors];
    const warnings = [...parseWarnings];
    let candidate: ImportCandidate;
    if (result.success) {
      candidate = result.data;
    } else {
      const issue = result.error.issues[0];
      errors.push(issueText(issue?.path ?? [], issue?.message ?? "invalid row"));
      candidate = {
        name: input.name || "(unnamed)",
        host: input.host,
        group: null,
        osType: "other",
        tags: [],
        favorite: false,
        notes: null,
        connections: [],
        source: input.source ?? "",
      };
    }
    for (const connection of candidate.connections) {
      if (
        connection.credentialId === null &&
        connection.username !== null &&
        CREDENTIAL_PROTOCOLS.has(connection.protocol)
      ) {
        const matches = byUsername.get(connection.username.toLowerCase()) ?? [];
        if (matches.length === 1) connection.credentialId = matches[0] ?? null;
      }
      connection.options = portableOptions(connection.protocol, connection.options);
    }
    const check = checkCandidate(candidate);
    errors.push(...check.errors);
    warnings.push(...check.warnings);
    const identity = importIdentity(candidate.name, candidate.host);
    const duplicateInImport = seen.has(identity);
    seen.add(identity);
    return {
      ...candidate,
      key: String(index),
      errors,
      warnings,
      duplicateOf: existing.get(identity) ?? null,
      duplicateInImport,
    };
  });
  return { format, rows, skippedPasswords: parsed.skippedPasswords, notices: parsed.notices };
}

/** Notes for an imported device: its own notes plus usernames that still need a credential. */
export function importNotes(candidate: ImportCandidate): string | null {
  const usernames = candidate.connections
    .filter((c) => c.username !== null && c.credentialId === null)
    .map((c) => `${c.protocol}: ${c.username ?? ""}`);
  const parts = [candidate.notes?.trim() ?? ""];
  if (usernames.length > 0) {
    parts.push(
      `Usernames from import (attach a credential): ${[...new Set(usernames)].join(", ")}`,
    );
  }
  const text = parts.filter((p) => p !== "").join("\n");
  return text === "" ? null : text.slice(0, 10_000);
}

export interface CommitInput {
  source: ImportSource;
  dryRun: boolean;
  defaultGroupId: string | null;
  skipDuplicates: boolean;
  devices: ImportCandidate[];
}

/**
 * Create the devices (or, with dryRun, only report what would happen). Groups named in rows are
 * matched by name (case-insensitive, top-level first) or created at the top level. Never creates
 * credentials; a row may only reference an existing one.
 */
export function commitImport(repo: InventoryRepository, input: CommitInput): ImportCommitResponse {
  const response: ImportCommitResponse = {
    dryRun: input.dryRun,
    created: [],
    skipped: [],
    groupsCreated: [],
  };
  if (input.defaultGroupId !== null) repo.getGroup(input.defaultGroupId);
  const existing = existingIdentities(repo);
  const groups = repo.listGroups();
  const groupIds = new Map<string, string | null>();
  const resolveGroup = (name: string | null): string | null => {
    if (name === null || name.trim() === "") return input.defaultGroupId;
    const key = name.trim().toLowerCase();
    const cached = groupIds.get(key);
    if (cached !== undefined) return cached;
    const match =
      groups.find((g) => g.parentId === null && g.name.toLowerCase() === key) ??
      groups.find((g) => g.name.toLowerCase() === key);
    let id: string | null;
    if (match !== undefined) {
      id = match.id;
    } else if (input.dryRun) {
      id = null;
      response.groupsCreated.push(name.trim());
    } else {
      id = repo.createGroup({ name: name.trim(), parentId: null }).id;
      response.groupsCreated.push(name.trim());
    }
    groupIds.set(key, id);
    return id;
  };

  for (const candidate of input.devices) {
    const identity = importIdentity(candidate.name, candidate.host);
    const skip = (reason: string): void => {
      response.skipped.push({ name: candidate.name, host: candidate.host, reason });
    };
    const check = checkCandidate(candidate);
    if (check.errors.length > 0) {
      skip(check.errors[0] ?? "invalid");
      continue;
    }
    if (input.skipDuplicates && existing.has(identity)) {
      skip("already in the inventory (same host and name)");
      continue;
    }
    const parsed = CreateDeviceRequestSchema.safeParse({
      name: candidate.name,
      host: candidate.host,
      tags: check.tags,
      groupId: null,
      osType: candidate.osType,
      notes: importNotes(candidate),
      favorite: candidate.favorite,
      connections: candidate.connections.map((c) => ({
        protocol: c.protocol,
        ...(c.port === null ? {} : { port: c.port }),
        credentialId: c.credentialId,
        options: portableOptions(c.protocol, c.options),
      })),
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      skip(issueText(issue?.path ?? [], issue?.message ?? "invalid"));
      continue;
    }
    try {
      const groupId = resolveGroup(candidate.group);
      const { connections, ...fields } = parsed.data;
      if (input.dryRun) {
        response.created.push({ id: null, name: fields.name, host: fields.host });
      } else {
        const device = repo.createDevice({ ...fields, groupId }, connections);
        response.created.push({ id: device.id, name: device.name, host: device.host });
      }
      existing.set(identity, { id: "", name: candidate.name });
    } catch (error) {
      skip(error instanceof Error ? error.message.slice(0, 200) : "could not be created");
    }
  }
  return response;
}
