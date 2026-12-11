import { createApiClient } from "@pitikaconsole/shared";
import type { DeviceListQuery } from "@pitikaconsole/shared";
import { platform } from "../platform";

export const apiClient = createApiClient({ baseUrl: platform.getServerBaseUrl() });

export const queryKeys = {
  health: ["health"] as const,
  engineInfo: ["engine-info"] as const,
  branding: ["branding"] as const,
  setupStatus: ["setup-status"] as const,
  me: ["me"] as const,
  vault: ["vault"] as const,
  groups: ["groups"] as const,
  devices: (query: DeviceListQuery = {}) => ["devices", query] as const,
  allDevices: ["devices"] as const,
  device: (id: string) => ["device", id] as const,
  deviceStatuses: ["device-statuses"] as const,
  credentials: ["credentials"] as const,
  personalCredentials: ["personal-credentials"] as const,
  personalConnectionLogins: ["personal-connection-logins"] as const,
  recoveryKey: ["vault-recovery-key"] as const,
  users: ["users"] as const,
  userGroups: ["user-groups"] as const,
  accessGrants: ["access-grants"] as const,
  recoveryCodes: ["recovery-codes"] as const,
  mailSettings: ["settings-mail"] as const,
  audit: (filter: Record<string, string>) => ["audit", filter] as const,
  settings: ["app-settings"] as const,
  scans: ["discovery-scans"] as const,
  scan: (id: string) => ["discovery-scan", id] as const,
  vulnStatus: ["vulnscan-status"] as const,
  vulnScans: ["vulnscan-scans"] as const,
  vulnScan: (id: string) => ["vulnscan-scan", id] as const,
  recordings: (filter: Record<string, string> = {}) => ["recordings", filter] as const,
  allRecordings: ["recordings"] as const,
  recording: (id: string) => ["recording", id] as const,
  notifications: ["notifications"] as const,
  alertSettings: ["alert-settings"] as const,
  alertIgnores: ["alert-ignores"] as const,
};
