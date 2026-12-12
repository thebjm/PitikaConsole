import type { z } from "zod";
import {
  EngineDemoResponseSchema,
  EngineInfoSchema,
  SwitchToPitikaResponseSchema,
} from "./engine.js";
import type { EngineDemoResponse, EngineInfo, SwitchToPitikaResponse } from "./engine.js";
import {
  AccessGrantListSchema,
  AccessGrantSchema,
  EffectiveAccessSchema,
  GrantVaultAccessResponseSchema,
  MailSettingsResponseSchema,
  MailTestResultSchema,
  MfaOptionsSchema,
  PasswordResetCheckResponseSchema,
  RecoveryCodesResponseSchema,
  RecoveryCodesStatusSchema,
  UserGroupListSchema,
  UserGroupSchema,
} from "./accounts.js";
import type {
  AccessGrant,
  ChangeMasterPasswordRequest,
  ChangePasswordRequest,
  CreateAccessGrantRequest,
  CreateUserGroupRequest,
  DesignateSuperuserRequest,
  EffectiveAccess,
  GrantVaultAccessResponse,
  MailSettingsResponse,
  MailTestRequest,
  MailTestResult,
  MfaLoginRequest,
  MfaOptions,
  RecoveryCodesResponse,
  RecoveryCodesStatus,
  RegenerateRecoveryCodesRequest,
  ReplaceAuthenticatorRequest,
  TransferSuperuserRequest,
  UpdateMailSettingsRequest,
  UpdateOwnEmailRequest,
  UpdateUserGroupRequest,
  UserGroup,
  PasswordResetCheckResponse,
} from "./accounts.js";
import {
  AuditPageSchema,
  CredentialListSchema,
  CredentialSchema,
  ConnectionSchema,
  DeviceListSchema,
  DeviceSchema,
  DeviceStatusListSchema,
  GroupListSchema,
  GroupSchema,
  InventoryExportSchema,
  LoginResponseSchema,
  MeResponseSchema,
  MfaEnrollResponseSchema,
  SetupStatusSchema,
  UserListSchema,
  UserSchema,
  VaultStatusSchema,
  WsTicketResponseSchema,
} from "./domain.js";
import type {
  AuditPage,
  AuditQuery,
  Connection,
  ConnectionInput,
  CreateCredentialRequest,
  CreateDeviceRequest,
  CreateGroupRequest,
  CreateUserRequest,
  Credential,
  Device,
  DeviceListQuery,
  DeviceStatus,
  Group,
  InventoryExport,
  LoginRequest,
  LoginResponse,
  MeResponse,
  MfaEnrollResponse,
  SetupRequest,
  SetupStatus,
  UpdateConnectionRequest,
  UpdateCredentialRequest,
  UpdateDeviceRequest,
  UpdateGroupRequest,
  UpdateUserRequest,
  User,
  VaultStatus,
  WsTicketResponse,
} from "./domain.js";
import { API_ROUTES, ApiErrorBodySchema, CSRF_HEADER, HealthResponseSchema } from "./schemas.js";
import {
  CreateRecoveryKeyResponseSchema,
  PersonalConnectionLoginListSchema,
  PersonalCredentialListSchema,
  PersonalCredentialSchema,
  RecoveryKeyStatusSchema,
  ResetVaultPasswordResponseSchema,
} from "./credmodes.js";
import type {
  ConnectionSignInRequest,
  CreatePersonalCredentialRequest,
  CreateRecoveryKeyResponse,
  PersonalConnectionLogin,
  PersonalCredential,
  RecoverVaultRequest,
  RecoveryKeyStatus,
  ResetVaultPasswordRequest,
  ResetVaultPasswordResponse,
  UpdatePersonalCredentialRequest,
} from "./credmodes.js";
import type { ConnectLogin } from "./ssh.js";
import { MfaPolicyResponseSchema } from "./mfa-policy.js";
import {
  AlertIgnoreListSchema,
  AlertIgnoreSchema,
  AlertSettingsResponseSchema,
  NotificationListSchema,
} from "./alerts.js";
import type {
  AlertIgnore,
  AlertSettingsResponse,
  IgnoreAlertRequest,
  MarkNotificationsReadRequest,
  NotificationList,
  UpdateAlertSettingsRequest,
} from "./alerts.js";
import type { DisableMfaRequest, MfaPolicyResponse, UpdateMfaPolicyRequest } from "./mfa-policy.js";
import {
  CreateSessionResponseSchema,
  HostKeyListSchema,
  SftpLimitsSchema,
  SftpListResponseSchema,
  SftpOkResponseSchema,
  TunnelSessionListSchema,
} from "./ssh.js";
import type {
  CreateSessionResponse,
  HostKey,
  SftpLimits,
  SftpListResponse,
  SftpOkResponse,
  TunnelSession,
} from "./ssh.js";
import type { HealthResponse } from "./schemas.js";
import { LdapSettingsResponseSchema, LdapTestResultSchema, TlsStatusSchema } from "./admin.js";
import { BrandingSchema } from "./branding.js";
import type { Branding, UpdateBrandingRequest } from "./branding.js";
import type {
  AuditExportFormat,
  LdapSettingsResponse,
  LdapTestRequest,
  LdapTestResult,
  LdapUserTestRequest,
  TlsStatus,
  UpdateLdapSettingsRequest,
  UploadCertificateRequest,
} from "./admin.js";
import { RemoteInfoSchema } from "./remote.js";
import {
  ServiceActionResponseSchema,
  ServiceDetailsSchema,
  ServiceListResponseSchema,
  ServiceLogTicketResponseSchema,
  ServiceTestResponseSchema,
} from "./services.js";
import type {
  ServiceAction,
  ServiceActionResponse,
  ServiceDetails,
  ServiceListResponse,
  ServiceLogTicketResponse,
  ServiceTestResponse,
} from "./services.js";
import type { RemoteInfo } from "./remote.js";
import { UserPreferencesSchema } from "./preferences.js";
import type { UpdatePreferencesRequest, UserPreferences } from "./preferences.js";
import { ScanListSchema, ScanSchema } from "./discovery.js";
import type { Scan, ScanSummary, StartScanRequest } from "./discovery.js";
import {
  VulnEngineStatusSchema,
  VulnScanDetailSchema,
  VulnScanListSchema,
  VulnScanSchema,
} from "./vulnscan.js";
import type {
  StartVulnScanRequest,
  UpdateVulnSettingsRequest,
  VulnEngineStatus,
  VulnExportFormat,
  VulnScan,
  VulnScanDetail,
} from "./vulnscan.js";
import { ImportCommitResponseSchema, ImportPreviewResponseSchema } from "./importing.js";
import type {
  ImportCommitRequest,
  ImportCommitResponse,
  ImportPreviewRequest,
  ImportPreviewResponse,
} from "./importing.js";
import {
  TrustOkSchema,
  AppSettingsResponseSchema,
  RecordingListSchema,
  RecordingSchema,
  StorageBrowseResultSchema,
  StorageCheckResultSchema,
} from "./recordings.js";
import type {
  AppSettingsResponse,
  Recording,
  RecordingListQuery,
  RecordingStorageInput,
  StorageBrowseResult,
  StorageCheckResult,
  UpdateAppSettingsRequest,
} from "./recordings.js";

export class ApiError extends Error {
  override readonly name = "ApiError";

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export interface ApiClientOptions {
  /**
   * Base URL of a PitikaConsole server, e.g. "https://pitika.home.arpa:8443".
   * An empty string means "same origin as the page", which is what the web app uses
   * when it is served by the server itself.
   */
  baseUrl: string;
  /** Injected for tests and for native wrappers that supply their own fetch. */
  fetch?: typeof globalThis.fetch;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiClient {
  readonly baseUrl: string;
  /** Remember the CSRF token from `/auth/me`; it is sent on every state-changing request. */
  setCsrfToken(token: string | null): void;
  /** Absolute ws:// or wss:// URL for a WebSocket route, resolved against baseUrl or the page origin. */
  wsUrl(path: string, pageOrigin?: string): string;

  getHealth(signal?: AbortSignal): Promise<HealthResponse>;

  getSetupStatus(signal?: AbortSignal): Promise<SetupStatus>;
  setup(body: SetupRequest): Promise<LoginResponse>;
  login(body: LoginRequest): Promise<LoginResponse>;
  submitMfa(code: string): Promise<LoginResponse>;
  /** Second step with a TOTP code or a recovery code. */
  submitSecondFactor(body: MfaLoginRequest): Promise<LoginResponse>;
  mfaOptions(signal?: AbortSignal): Promise<MfaOptions>;
  requestMfaEmailReset(): Promise<void>;
  confirmMfaEmailReset(token: string): Promise<void>;
  /** "Forgot password?": always resolves the same way, whether or not the account exists. */
  requestPasswordReset(login: string): Promise<void>;
  checkPasswordReset(token: string): Promise<PasswordResetCheckResponse>;
  completePasswordReset(token: string, newPassword: string): Promise<void>;
  changePassword(body: ChangePasswordRequest): Promise<void>;
  updateOwnEmail(body: UpdateOwnEmailRequest): Promise<User>;
  recoveryCodesStatus(signal?: AbortSignal): Promise<RecoveryCodesStatus>;
  regenerateRecoveryCodes(body: RegenerateRecoveryCodesRequest): Promise<RecoveryCodesResponse>;
  replaceAuthenticator(body: ReplaceAuthenticatorRequest): Promise<LoginResponse>;
  /** Turn your own 2FA off (only when the 2FA policy makes it optional for you). */
  disableOwnMfa(body: DisableMfaRequest): Promise<User>;
  /** Admins can read the 2FA policy; only the superuser can change it. */
  getMfaPolicy(signal?: AbortSignal): Promise<MfaPolicyResponse>;
  updateMfaPolicy(body: UpdateMfaPolicyRequest): Promise<MfaPolicyResponse>;
  /** Device / service down and up alerts for the devices this user can see. */
  listNotifications(signal?: AbortSignal): Promise<NotificationList>;
  markNotificationsRead(body: MarkNotificationsReadRequest): Promise<NotificationList>;
  /** Operators and admins: stop alerts for a device or one of its services. */
  ignoreAlert(body: IgnoreAlertRequest): Promise<AlertIgnore>;
  /** Admins: ignored alerts, and resuming them. */
  listAlertIgnores(signal?: AbortSignal): Promise<AlertIgnore[]>;
  resumeAlert(id: string): Promise<void>;
  getAlertSettings(signal?: AbortSignal): Promise<AlertSettingsResponse>;
  updateAlertSettings(body: UpdateAlertSettingsRequest): Promise<AlertSettingsResponse>;
  changeMasterPassword(body: ChangeMasterPasswordRequest): Promise<VaultStatus>;
  grantVaultAccess(userId: string): Promise<GrantVaultAccessResponse>;
  /** Superuser: reset someone's forgotten master password (their own too). */
  resetVaultPassword(
    userId: string,
    body: ResetVaultPasswordRequest,
  ): Promise<ResetVaultPasswordResponse>;
  getRecoveryKeyStatus(signal?: AbortSignal): Promise<RecoveryKeyStatus>;
  createRecoveryKey(): Promise<CreateRecoveryKeyResponse>;
  /** Superuser: forgot your master password? Unlock with the recovery key and set a new one. */
  recoverVault(body: RecoverVaultRequest): Promise<VaultStatus>;
  createPersonalVault(masterPassword: string): Promise<VaultStatus>;
  listPersonalCredentials(signal?: AbortSignal): Promise<PersonalCredential[]>;
  createPersonalCredential(body: CreatePersonalCredentialRequest): Promise<PersonalCredential>;
  updatePersonalCredential(
    id: string,
    body: UpdatePersonalCredentialRequest,
  ): Promise<PersonalCredential>;
  deletePersonalCredential(id: string): Promise<void>;
  listPersonalConnectionLogins(
    signal?: AbortSignal,
  ): Promise<{ connectionId: string; credentialId: string }[]>;
  setPersonalConnectionLogin(body: PersonalConnectionLogin): Promise<void>;
  /** Service panels: give the login for an "ask"/"ad" connection (kept in memory until sign-out). */
  connectionSignIn(connectionId: string, body: ConnectionSignInRequest): Promise<void>;
  revokeVaultAccess(userId: string): Promise<void>;
  retireSharedMasterPassword(): Promise<VaultStatus>;
  designateSuperuser(body: DesignateSuperuserRequest): Promise<User>;
  transferSuperuser(body: TransferSuperuserRequest): Promise<User>;
  getMailSettings(signal?: AbortSignal): Promise<MailSettingsResponse>;
  updateMailSettings(body: UpdateMailSettingsRequest): Promise<MailSettingsResponse>;
  testMail(body: MailTestRequest): Promise<MailTestResult>;
  listUserGroups(signal?: AbortSignal): Promise<UserGroup[]>;
  createUserGroup(body: CreateUserGroupRequest): Promise<UserGroup>;
  updateUserGroup(id: string, body: UpdateUserGroupRequest): Promise<UserGroup>;
  deleteUserGroup(id: string): Promise<void>;
  listAccessGrants(signal?: AbortSignal): Promise<AccessGrant[]>;
  createAccessGrant(body: CreateAccessGrantRequest): Promise<AccessGrant>;
  deleteAccessGrant(id: string): Promise<void>;
  effectiveAccess(userId: string, signal?: AbortSignal): Promise<EffectiveAccess>;
  logout(): Promise<void>;
  me(signal?: AbortSignal): Promise<MeResponse>;
  enrollMfa(): Promise<MfaEnrollResponse>;
  verifyMfa(code: string): Promise<LoginResponse>;

  listUsers(signal?: AbortSignal): Promise<User[]>;
  createUser(body: CreateUserRequest): Promise<User>;
  updateUser(id: string, body: UpdateUserRequest): Promise<User>;
  /** Delete a user for good (Disable is the reversible option). The audit log keeps their name. */
  deleteUser(id: string): Promise<void>;

  getVaultStatus(signal?: AbortSignal): Promise<VaultStatus>;
  unlockVault(masterPassword: string, newMasterPassword?: string): Promise<VaultStatus>;
  lockVault(): Promise<VaultStatus>;

  listGroups(signal?: AbortSignal): Promise<Group[]>;
  createGroup(body: CreateGroupRequest): Promise<Group>;
  updateGroup(id: string, body: UpdateGroupRequest): Promise<Group>;
  deleteGroup(id: string): Promise<void>;

  listDevices(query?: DeviceListQuery, signal?: AbortSignal): Promise<Device[]>;
  getDevice(id: string, signal?: AbortSignal): Promise<Device>;
  createDevice(body: CreateDeviceRequest): Promise<Device>;
  updateDevice(id: string, body: UpdateDeviceRequest): Promise<Device>;
  deleteDevice(id: string): Promise<void>;
  getDeviceStatuses(signal?: AbortSignal): Promise<DeviceStatus[]>;

  createConnection(deviceId: string, body: ConnectionInput): Promise<Connection>;
  updateConnection(id: string, body: UpdateConnectionRequest): Promise<Connection>;
  deleteConnection(id: string): Promise<void>;

  listCredentials(signal?: AbortSignal): Promise<Credential[]>;
  createCredential(body: CreateCredentialRequest): Promise<Credential>;
  updateCredential(id: string, body: UpdateCredentialRequest): Promise<Credential>;
  deleteCredential(id: string): Promise<void>;

  listAudit(query?: AuditQuery, signal?: AbortSignal): Promise<AuditPage>;
  exportInventory(signal?: AbortSignal): Promise<InventoryExport>;
  createWsTicket(): Promise<WsTicketResponse>;

  /** Open an SSH session for a saved connection; returns a single-use tunnel token. */
  createSession(
    connectionId: string,
    extra?: { login?: ConnectLogin; personalCredentialId?: string },
  ): Promise<CreateSessionResponse>;
  listSessions(signal?: AbortSignal): Promise<TunnelSession[]>;
  closeSession(id: string): Promise<void>;
  listHostKeys(signal?: AbortSignal): Promise<HostKey[]>;
  deleteHostKey(id: string): Promise<void>;

  sftpLimits(signal?: AbortSignal): Promise<SftpLimits>;
  remoteInfo(signal?: AbortSignal): Promise<RemoteInfo>;
  /** Admins: PitikaEngine status. */
  engineInfo(signal?: AbortSignal): Promise<EngineInfo>;
  /** Admins: start the built-in PitikaEngine test display. */
  createEngineDemo(size: { width: number; height: number }): Promise<EngineDemoResponse>;
  /** Admins: move existing Classic Telnet/VNC/RDP connections to PitikaEngine (apply=false counts). */
  switchExistingToPitika(apply: boolean): Promise<SwitchToPitikaResponse>;
  sftpList(sessionId: string, path?: string, signal?: AbortSignal): Promise<SftpListResponse>;
  sftpMkdir(sessionId: string, path: string): Promise<SftpOkResponse>;
  sftpRename(sessionId: string, from: string, to: string): Promise<SftpOkResponse>;
  sftpDelete(sessionId: string, path: string): Promise<SftpOkResponse>;
  /** Upload raw bytes into `directory/name`. `overwrite` replaces an existing file. */
  sftpUpload(
    sessionId: string,
    directory: string,
    name: string,
    body: Blob,
    overwrite?: boolean,
  ): Promise<SftpOkResponse>;
  /** URL for a browser download (GET with the session cookie). */
  sftpDownloadUrl(sessionId: string, path: string): string;

  /** Services panel: systemd units / Windows services / containers behind a connection. */
  listServices(connectionId: string, signal?: AbortSignal): Promise<ServiceListResponse>;
  /** Sign in to a WinRM connection and run a read-only probe (the Test button). */
  testServiceConnection(connectionId: string): Promise<ServiceTestResponse>;
  getService(connectionId: string, id: string, signal?: AbortSignal): Promise<ServiceDetails>;
  /** Start, stop or restart. Always sends confirm: true; ask the user before calling. */
  serviceAction(
    connectionId: string,
    id: string,
    action: ServiceAction,
    /** Only when sudo asked for one; used once on the server, never stored. */
    sudoPassword?: string,
  ): Promise<ServiceActionResponse>;
  /** Single-use token for `WS /tunnels/logs?token=` (live logs of one service). */
  createServiceLogTicket(
    connectionId: string,
    id: string,
    sudoPassword?: string,
  ): Promise<ServiceLogTicketResponse>;

  /** The signed-in user's UI preferences (theme, terminal, saved tabs). */
  getPreferences(signal?: AbortSignal): Promise<UserPreferences>;
  updatePreferences(body: UpdatePreferencesRequest): Promise<UserPreferences>;

  getSettings(signal?: AbortSignal): Promise<AppSettingsResponse>;
  updateSettings(body: UpdateAppSettingsRequest): Promise<AppSettingsResponse>;

  startScan(body: StartScanRequest): Promise<Scan>;
  listScans(signal?: AbortSignal): Promise<ScanSummary[]>;
  getScan(id: string, signal?: AbortSignal): Promise<Scan>;
  cancelScan(id: string): Promise<Scan>;

  /** Vulnerability scans (Nuclei): engine status, admin settings and checks, scans. */
  getVulnStatus(signal?: AbortSignal): Promise<VulnEngineStatus>;
  updateVulnSettings(body: UpdateVulnSettingsRequest): Promise<VulnEngineStatus>;
  updateVulnTemplates(): Promise<VulnEngineStatus>;
  /** Offline update: a nuclei-templates .tar.gz. */
  uploadVulnTemplates(body: Blob, fileName: string): Promise<VulnEngineStatus>;
  revertVulnTemplates(): Promise<VulnEngineStatus>;
  startVulnScan(body: StartVulnScanRequest): Promise<VulnScan>;
  listVulnScans(signal?: AbortSignal): Promise<VulnScan[]>;
  getVulnScan(id: string, signal?: AbortSignal): Promise<VulnScanDetail>;
  cancelVulnScan(id: string): Promise<VulnScan>;
  deleteVulnScan(id: string): Promise<void>;
  /** URL for a browser download of the report. */
  vulnScanExportUrl(id: string, format: VulnExportFormat): string;

  importPreview(body: ImportPreviewRequest): Promise<ImportPreviewResponse>;
  importCommit(body: ImportCommitRequest): Promise<ImportCommitResponse>;
  /** Inventory as CSV (admins; no secrets). */
  inventoryCsvUrl(): string;

  listRecordings(query?: RecordingListQuery, signal?: AbortSignal): Promise<Recording[]>;
  getRecording(id: string, signal?: AbortSignal): Promise<Recording>;
  deleteRecording(id: string): Promise<void>;
  /** The recording file (asciicast text or remote display protocol dump); fetch with the session cookie. */
  recordingFileUrl(id: string): string;
  /** Admins: retry moving a recording to the storage target. */
  retryRecordingTransfer(id: string): Promise<Recording>;
  /** Admins: test a storage target (exists, writable, free space). */
  checkRecordingStorage(target: RecordingStorageInput): Promise<StorageCheckResult>;
  /** Admins: create the target folder (with parents), then test it. */
  createRecordingStorageFolder(target: RecordingStorageInput): Promise<StorageCheckResult>;
  /** Admins: list folders on this server to pick a local storage folder. */
  browseRecordingStorage(path?: string): Promise<StorageBrowseResult>;
  /** Admins: trust an SFTP server's host key after comparing the fingerprint. */
  trustRecordingStorageHostKey(connectionId: string, fingerprint: string): Promise<void>;

  /** Admins: download URL for every audit entry matching `query` (cursor/limit ignored). */
  auditExportUrl(format: AuditExportFormat, query?: AuditQuery): string;

  /** Admins: AD / LDAP sign-in settings (the bind password is never returned). */
  getLdapSettings(signal?: AbortSignal): Promise<LdapSettingsResponse>;
  updateLdapSettings(body: UpdateLdapSettingsRequest): Promise<LdapSettingsResponse>;
  testLdap(body: LdapTestRequest): Promise<LdapTestResult>;
  testLdapUser(body: LdapUserTestRequest): Promise<LdapTestResult>;

  /** Admins: the HTTPS certificate in use. */
  getTlsStatus(signal?: AbortSignal): Promise<TlsStatus>;
  uploadCertificate(body: UploadCertificateRequest): Promise<TlsStatus>;
  /** Admins: drop the uploaded certificate and generate a fresh self-signed one. */
  useSelfSignedCertificate(): Promise<TlsStatus>;
  /** Public: the certificate (PEM) this server presents. */
  tlsCertificateDownloadUrl(): string;

  /** Public: organisation name and logo URL (shown on the sign-in screen too). */
  getBranding(signal?: AbortSignal): Promise<Branding>;
  /** Superuser only: change the organisation name and/or logo. */
  updateBranding(body: UpdateBrandingRequest): Promise<Branding>;
  /** Superuser only: back to the default PitikaConsole logo and name. */
  resetBranding(): Promise<Branding>;
  /** Absolute URL for a same-origin path such as branding.logoUrl (native shells need it). */
  resolveUrl(path: string): string;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return "";
  const url = new URL(trimmed);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Server URL must use http or https, got ${url.protocol}`);
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function toQueryString(query: Record<string, string | number | undefined> | undefined): string {
  if (query === undefined) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== "") params.set(key, String(value));
  }
  const text = params.toString();
  return text === "" ? "" : `?${text}`;
}

export function createApiClient(options: ApiClientOptions): ApiClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  // Resolve the global fetch at call time so it can be replaced (tests, native shells) after import.
  const doFetch: typeof globalThis.fetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  let csrfToken: string | null = null;

  async function request<S extends z.ZodType>(
    method: Method,
    path: string,
    schema: S | null,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<z.infer<S>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (method !== "GET" && csrfToken !== null) headers[CSRF_HEADER] = csrfToken;
    const init: RequestInit = {
      method,
      headers,
      // Same-origin by default; a native shell pointing at another origin needs cookies too.
      credentials: baseUrl === "" ? "same-origin" : "include",
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (signal) init.signal = signal;
    const response = await doFetch(`${baseUrl}${path}`, init);
    const data: unknown =
      response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (!response.ok) {
      const parsed = ApiErrorBodySchema.safeParse(data);
      if (parsed.success) {
        throw new ApiError(
          response.status,
          parsed.data.error.code,
          parsed.data.error.message,
          parsed.data.error.details,
        );
      }
      throw new ApiError(response.status, "http_error", `Request failed with ${response.status}`);
    }
    if (schema === null) return undefined as z.infer<S>;
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new ApiError(response.status, "invalid_response", "Server returned an unexpected body");
    }
    return parsed.data;
  }

  const get = <S extends z.ZodType>(path: string, schema: S, signal?: AbortSignal) =>
    request("GET", path, schema, undefined, signal);
  const send = <S extends z.ZodType>(method: Method, path: string, schema: S, body?: unknown) =>
    request(method, path, schema, body ?? {});
  const remove = async (path: string): Promise<void> => {
    await request("DELETE", path, null);
  };
  const enc = encodeURIComponent;
  /** Session-creating calls return a fresh CSRF token; keep it for the next request. */
  const remember = async (pending: Promise<LoginResponse>): Promise<LoginResponse> => {
    const result = await pending;
    csrfToken = result.csrfToken;
    return result;
  };

  return {
    baseUrl,
    setCsrfToken(token) {
      csrfToken = token;
    },
    wsUrl(path, pageOrigin) {
      const origin = baseUrl !== "" ? baseUrl : pageOrigin;
      if (origin === undefined || origin === "") {
        throw new Error("wsUrl needs a baseUrl or the page origin");
      }
      const url = new URL(`${origin.replace(/\/+$/, "")}${path}`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return url.toString();
    },

    getHealth: (signal) => get(API_ROUTES.health, HealthResponseSchema, signal),

    getSetupStatus: (signal) => get(API_ROUTES.setupStatus, SetupStatusSchema, signal),
    setup: (body) => remember(send("POST", API_ROUTES.setup, LoginResponseSchema, body)),
    login: (body) => remember(send("POST", API_ROUTES.login, LoginResponseSchema, body)),
    submitMfa: (code) => remember(send("POST", API_ROUTES.mfa, LoginResponseSchema, { code })),
    submitSecondFactor: (body) => remember(send("POST", API_ROUTES.mfa, LoginResponseSchema, body)),
    mfaOptions: (signal) => get(API_ROUTES.mfaOptions, MfaOptionsSchema, signal),
    requestMfaEmailReset: async () => {
      await request("POST", API_ROUTES.mfaEmailReset, null, {});
    },
    confirmMfaEmailReset: async (token) => {
      await request("POST", API_ROUTES.mfaEmailResetConfirm, null, { token });
    },
    requestPasswordReset: async (login) => {
      await request("POST", API_ROUTES.passwordReset, null, { login });
    },
    checkPasswordReset: (token) =>
      send("POST", API_ROUTES.passwordResetCheck, PasswordResetCheckResponseSchema, { token }),
    completePasswordReset: async (token, newPassword) => {
      await request("POST", API_ROUTES.passwordResetComplete, null, { token, newPassword });
    },
    changePassword: async (body) => {
      await request("POST", API_ROUTES.mePassword, null, body);
    },
    updateOwnEmail: (body) => send("PUT", API_ROUTES.meEmail, UserSchema, body),
    recoveryCodesStatus: (signal) =>
      get(API_ROUTES.meRecoveryCodes, RecoveryCodesStatusSchema, signal),
    regenerateRecoveryCodes: (body) =>
      send("POST", API_ROUTES.meRecoveryCodes, RecoveryCodesResponseSchema, body),
    replaceAuthenticator: (body) =>
      remember(send("POST", API_ROUTES.meReplaceAuthenticator, LoginResponseSchema, body)),
    disableOwnMfa: (body) => send("POST", API_ROUTES.meDisableMfa, UserSchema, body),
    getMfaPolicy: (signal) => get(API_ROUTES.mfaPolicy, MfaPolicyResponseSchema, signal),
    updateMfaPolicy: (body) => send("PUT", API_ROUTES.mfaPolicy, MfaPolicyResponseSchema, body),
    listNotifications: (signal) => get(API_ROUTES.notifications, NotificationListSchema, signal),
    markNotificationsRead: (body) =>
      send("POST", API_ROUTES.notificationsRead, NotificationListSchema, body),
    ignoreAlert: (body) => send("POST", API_ROUTES.alertIgnores, AlertIgnoreSchema, body),
    listAlertIgnores: async (signal) =>
      (await get(API_ROUTES.alertIgnores, AlertIgnoreListSchema, signal)).items,
    resumeAlert: (id) => remove(`${API_ROUTES.alertIgnores}/${enc(id)}`),
    getAlertSettings: (signal) =>
      get(API_ROUTES.alertSettings, AlertSettingsResponseSchema, signal),
    updateAlertSettings: (body) =>
      send("PUT", API_ROUTES.alertSettings, AlertSettingsResponseSchema, body),
    changeMasterPassword: (body) =>
      send("POST", API_ROUTES.vaultMasterPassword, VaultStatusSchema, body),
    grantVaultAccess: (userId) =>
      send(
        "POST",
        `${API_ROUTES.users}/${enc(userId)}/vault-access`,
        GrantVaultAccessResponseSchema,
      ),
    revokeVaultAccess: (userId) => remove(`${API_ROUTES.users}/${enc(userId)}/vault-access`),
    resetVaultPassword: (userId, body) =>
      send(
        "POST",
        `${API_ROUTES.users}/${enc(userId)}/vault-reset`,
        ResetVaultPasswordResponseSchema,
        body,
      ),
    getRecoveryKeyStatus: (signal) =>
      get(API_ROUTES.vaultRecoveryKey, RecoveryKeyStatusSchema, signal),
    createRecoveryKey: () =>
      send("POST", API_ROUTES.vaultRecoveryKey, CreateRecoveryKeyResponseSchema),
    recoverVault: (body) => send("POST", API_ROUTES.vaultRecover, VaultStatusSchema, body),
    createPersonalVault: (masterPassword) =>
      send("POST", API_ROUTES.vaultPersonal, VaultStatusSchema, { masterPassword }),
    listPersonalCredentials: async (signal) =>
      (await get(API_ROUTES.personalCredentials, PersonalCredentialListSchema, signal)).items,
    createPersonalCredential: (body) =>
      send("POST", API_ROUTES.personalCredentials, PersonalCredentialSchema, body),
    updatePersonalCredential: (id, body) =>
      send("PATCH", `${API_ROUTES.personalCredentials}/${enc(id)}`, PersonalCredentialSchema, body),
    deletePersonalCredential: (id) => remove(`${API_ROUTES.personalCredentials}/${enc(id)}`),
    listPersonalConnectionLogins: async (signal) =>
      (await get(API_ROUTES.personalConnectionLogins, PersonalConnectionLoginListSchema, signal))
        .items,
    setPersonalConnectionLogin: async (body) => {
      await request("PUT", API_ROUTES.personalConnectionLogins, null, body);
    },
    connectionSignIn: async (connectionId, body) => {
      await request("POST", `${API_ROUTES.connectionSignIn}/${enc(connectionId)}`, null, body);
    },
    retireSharedMasterPassword: () => send("POST", API_ROUTES.vaultRetireShared, VaultStatusSchema),
    designateSuperuser: (body) => send("POST", API_ROUTES.superuser, UserSchema, body),
    transferSuperuser: (body) => send("POST", API_ROUTES.superuserTransfer, UserSchema, body),
    getMailSettings: (signal) => get(API_ROUTES.mail, MailSettingsResponseSchema, signal),
    updateMailSettings: (body) => send("PUT", API_ROUTES.mail, MailSettingsResponseSchema, body),
    testMail: (body) => send("POST", API_ROUTES.mailTest, MailTestResultSchema, body),
    listUserGroups: async (signal) =>
      (await get(API_ROUTES.userGroups, UserGroupListSchema, signal)).items,
    createUserGroup: (body) => send("POST", API_ROUTES.userGroups, UserGroupSchema, body),
    updateUserGroup: (id, body) =>
      send("PATCH", `${API_ROUTES.userGroups}/${enc(id)}`, UserGroupSchema, body),
    deleteUserGroup: (id) => remove(`${API_ROUTES.userGroups}/${enc(id)}`),
    listAccessGrants: async (signal) =>
      (await get(API_ROUTES.accessGrants, AccessGrantListSchema, signal)).items,
    createAccessGrant: (body) => send("POST", API_ROUTES.accessGrants, AccessGrantSchema, body),
    deleteAccessGrant: (id) => remove(`${API_ROUTES.accessGrants}/${enc(id)}`),
    effectiveAccess: (userId, signal) =>
      get(`${API_ROUTES.effectiveAccess}/${enc(userId)}`, EffectiveAccessSchema, signal),
    logout: async () => {
      await request("POST", API_ROUTES.logout, null, {});
      csrfToken = null;
    },
    me: async (signal) => {
      const me = await get(API_ROUTES.me, MeResponseSchema, signal);
      csrfToken = me.csrfToken;
      return me;
    },
    enrollMfa: () => send("POST", API_ROUTES.mfaEnroll, MfaEnrollResponseSchema),
    verifyMfa: (code) =>
      remember(send("POST", API_ROUTES.mfaVerify, LoginResponseSchema, { code })),

    listUsers: async (signal) => (await get(API_ROUTES.users, UserListSchema, signal)).items,
    createUser: (body) => send("POST", API_ROUTES.users, UserSchema, body),
    updateUser: (id, body) => send("PATCH", `${API_ROUTES.users}/${enc(id)}`, UserSchema, body),
    deleteUser: (id) => remove(`${API_ROUTES.users}/${enc(id)}`),

    getVaultStatus: (signal) => get(API_ROUTES.vaultStatus, VaultStatusSchema, signal),
    unlockVault: (masterPassword, newMasterPassword) =>
      send(
        "POST",
        API_ROUTES.vaultUnlock,
        VaultStatusSchema,
        newMasterPassword === undefined
          ? { masterPassword }
          : { masterPassword, newMasterPassword },
      ),
    lockVault: () => send("POST", API_ROUTES.vaultLock, VaultStatusSchema),

    listGroups: async (signal) => (await get(API_ROUTES.groups, GroupListSchema, signal)).items,
    createGroup: (body) => send("POST", API_ROUTES.groups, GroupSchema, body),
    updateGroup: (id, body) => send("PATCH", `${API_ROUTES.groups}/${enc(id)}`, GroupSchema, body),
    deleteGroup: (id) => remove(`${API_ROUTES.groups}/${enc(id)}`),

    listDevices: async (query, signal) =>
      (await get(`${API_ROUTES.devices}${toQueryString(query)}`, DeviceListSchema, signal)).items,
    getDevice: (id, signal) => get(`${API_ROUTES.devices}/${enc(id)}`, DeviceSchema, signal),
    createDevice: (body) => send("POST", API_ROUTES.devices, DeviceSchema, body),
    updateDevice: (id, body) =>
      send("PATCH", `${API_ROUTES.devices}/${enc(id)}`, DeviceSchema, body),
    deleteDevice: (id) => remove(`${API_ROUTES.devices}/${enc(id)}`),
    getDeviceStatuses: async (signal) =>
      (await get(API_ROUTES.deviceStatus, DeviceStatusListSchema, signal)).items,

    createConnection: (deviceId, body) =>
      send("POST", `${API_ROUTES.devices}/${enc(deviceId)}/connections`, ConnectionSchema, body),
    updateConnection: (id, body) =>
      send("PATCH", `${API_ROUTES.connections}/${enc(id)}`, ConnectionSchema, body),
    deleteConnection: (id) => remove(`${API_ROUTES.connections}/${enc(id)}`),

    listCredentials: async (signal) =>
      (await get(API_ROUTES.credentials, CredentialListSchema, signal)).items,
    createCredential: (body) => send("POST", API_ROUTES.credentials, CredentialSchema, body),
    updateCredential: (id, body) =>
      send("PATCH", `${API_ROUTES.credentials}/${enc(id)}`, CredentialSchema, body),
    deleteCredential: (id) => remove(`${API_ROUTES.credentials}/${enc(id)}`),

    listAudit: (query, signal) =>
      get(
        `${API_ROUTES.audit}${toQueryString(query as Record<string, string | number | undefined>)}`,
        AuditPageSchema,
        signal,
      ),
    exportInventory: (signal) => get(API_ROUTES.export, InventoryExportSchema, signal),
    createWsTicket: () => send("POST", API_ROUTES.wsTicket, WsTicketResponseSchema),

    createSession: (connectionId, extra) =>
      send("POST", API_ROUTES.sessions, CreateSessionResponseSchema, { connectionId, ...extra }),
    listSessions: async (signal) =>
      (await get(API_ROUTES.sessions, TunnelSessionListSchema, signal)).items,
    closeSession: (id) => remove(`${API_ROUTES.sessions}/${enc(id)}`),
    listHostKeys: async (signal) =>
      (await get(API_ROUTES.hostKeys, HostKeyListSchema, signal)).items,
    deleteHostKey: (id) => remove(`${API_ROUTES.hostKeys}/${enc(id)}`),

    sftpLimits: (signal) => get(`${API_ROUTES.sftp}/limits`, SftpLimitsSchema, signal),
    remoteInfo: (signal) => get(API_ROUTES.remoteInfo, RemoteInfoSchema, signal),
    engineInfo: (signal) => get(API_ROUTES.engineInfo, EngineInfoSchema, signal),
    createEngineDemo: (size) => send("POST", API_ROUTES.engineDemo, EngineDemoResponseSchema, size),
    switchExistingToPitika: (apply) =>
      send("POST", API_ROUTES.engineSwitchExisting, SwitchToPitikaResponseSchema, { apply }),
    sftpList: (sessionId, path, signal) =>
      get(
        `${API_ROUTES.sftp}/${enc(sessionId)}/list${toQueryString({ path })}`,
        SftpListResponseSchema,
        signal,
      ),
    sftpMkdir: (sessionId, path) =>
      send("POST", `${API_ROUTES.sftp}/${enc(sessionId)}/mkdir`, SftpOkResponseSchema, { path }),
    sftpRename: (sessionId, from, to) =>
      send("POST", `${API_ROUTES.sftp}/${enc(sessionId)}/rename`, SftpOkResponseSchema, {
        from,
        to,
      }),
    sftpDelete: (sessionId, path) =>
      send("POST", `${API_ROUTES.sftp}/${enc(sessionId)}/delete`, SftpOkResponseSchema, {
        path,
        confirm: true,
      }),
    sftpUpload: async (sessionId, directory, name, body, overwrite = false) => {
      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/octet-stream",
      };
      if (csrfToken !== null) headers[CSRF_HEADER] = csrfToken;
      const query = toQueryString({ path: directory, name, overwrite: overwrite ? "true" : "" });
      const response = await doFetch(
        `${baseUrl}${API_ROUTES.sftp}/${enc(sessionId)}/upload${query}`,
        {
          method: "POST",
          headers,
          body,
          credentials: baseUrl === "" ? "same-origin" : "include",
        },
      );
      const data: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const parsed = ApiErrorBodySchema.safeParse(data);
        if (parsed.success) {
          throw new ApiError(response.status, parsed.data.error.code, parsed.data.error.message);
        }
        throw new ApiError(response.status, "http_error", `Upload failed with ${response.status}`);
      }
      const parsed = SftpOkResponseSchema.safeParse(data);
      if (!parsed.success) {
        throw new ApiError(
          response.status,
          "invalid_response",
          "Server returned an unexpected body",
        );
      }
      return parsed.data;
    },
    sftpDownloadUrl: (sessionId, path) =>
      `${baseUrl}${API_ROUTES.sftp}/${enc(sessionId)}/download${toQueryString({ path })}`,

    listServices: (connectionId, signal) =>
      get(`${API_ROUTES.services}/${enc(connectionId)}`, ServiceListResponseSchema, signal),
    testServiceConnection: (connectionId) =>
      send(
        "POST",
        `${API_ROUTES.services}/${enc(connectionId)}/test`,
        ServiceTestResponseSchema,
        {},
      ),
    getService: (connectionId, id, signal) =>
      get(
        `${API_ROUTES.services}/${enc(connectionId)}/items/${enc(id)}`,
        ServiceDetailsSchema,
        signal,
      ),
    serviceAction: (connectionId, id, action, sudoPassword) =>
      send(
        "POST",
        `${API_ROUTES.services}/${enc(connectionId)}/items/${enc(id)}/actions`,
        ServiceActionResponseSchema,
        sudoPassword === undefined
          ? { action, confirm: true }
          : { action, confirm: true, sudoPassword },
      ),
    createServiceLogTicket: (connectionId, id, sudoPassword) =>
      send(
        "POST",
        `${API_ROUTES.services}/${enc(connectionId)}/items/${enc(id)}/logs`,
        ServiceLogTicketResponseSchema,
        sudoPassword === undefined ? {} : { sudoPassword },
      ),

    getPreferences: (signal) => get(API_ROUTES.preferences, UserPreferencesSchema, signal),
    updatePreferences: (body) => send("PUT", API_ROUTES.preferences, UserPreferencesSchema, body),

    getSettings: (signal) => get(API_ROUTES.settings, AppSettingsResponseSchema, signal),
    updateSettings: (body) => send("PUT", API_ROUTES.settings, AppSettingsResponseSchema, body),

    startScan: (body) => send("POST", API_ROUTES.discoveryScans, ScanSchema, body),
    listScans: async (signal) =>
      (await get(API_ROUTES.discoveryScans, ScanListSchema, signal)).items,
    getScan: (id, signal) => get(`${API_ROUTES.discoveryScans}/${enc(id)}`, ScanSchema, signal),
    cancelScan: (id) => send("POST", `${API_ROUTES.discoveryScans}/${enc(id)}/cancel`, ScanSchema),

    getVulnStatus: (signal) => get(`${API_ROUTES.vulnScan}/status`, VulnEngineStatusSchema, signal),
    updateVulnSettings: (body) =>
      send("PUT", `${API_ROUTES.vulnScan}/settings`, VulnEngineStatusSchema, body),
    updateVulnTemplates: () =>
      send("POST", `${API_ROUTES.vulnScan}/templates/update`, VulnEngineStatusSchema),
    uploadVulnTemplates: async (body, fileName) => {
      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/octet-stream",
      };
      if (csrfToken !== null) headers[CSRF_HEADER] = csrfToken;
      const response = await doFetch(
        `${baseUrl}${API_ROUTES.vulnScan}/templates/upload${toQueryString({ name: fileName })}`,
        {
          method: "POST",
          headers,
          body,
          credentials: baseUrl === "" ? "same-origin" : "include",
        },
      );
      const data: unknown = await response.json().catch(() => undefined);
      if (!response.ok) {
        const parsed = ApiErrorBodySchema.safeParse(data);
        if (parsed.success) {
          throw new ApiError(response.status, parsed.data.error.code, parsed.data.error.message);
        }
        throw new ApiError(response.status, "http_error", `Upload failed with ${response.status}`);
      }
      const parsed = VulnEngineStatusSchema.safeParse(data);
      if (!parsed.success) {
        throw new ApiError(
          response.status,
          "invalid_response",
          "Server returned an unexpected body",
        );
      }
      return parsed.data;
    },
    revertVulnTemplates: () =>
      request("DELETE", `${API_ROUTES.vulnScan}/templates`, VulnEngineStatusSchema),
    startVulnScan: (body) => send("POST", `${API_ROUTES.vulnScan}/scans`, VulnScanSchema, body),
    listVulnScans: async (signal) =>
      (await get(`${API_ROUTES.vulnScan}/scans`, VulnScanListSchema, signal)).items,
    getVulnScan: (id, signal) =>
      get(`${API_ROUTES.vulnScan}/scans/${enc(id)}`, VulnScanDetailSchema, signal),
    cancelVulnScan: (id) =>
      send("POST", `${API_ROUTES.vulnScan}/scans/${enc(id)}/cancel`, VulnScanSchema),
    deleteVulnScan: (id) => remove(`${API_ROUTES.vulnScan}/scans/${enc(id)}`),
    vulnScanExportUrl: (id, format) =>
      `${baseUrl}${API_ROUTES.vulnScan}/scans/${enc(id)}/export${toQueryString({ format })}`,

    importPreview: (body) =>
      send("POST", API_ROUTES.importPreview, ImportPreviewResponseSchema, body),
    importCommit: (body) => send("POST", API_ROUTES.importCommit, ImportCommitResponseSchema, body),
    inventoryCsvUrl: () => `${baseUrl}${API_ROUTES.export}?format=csv`,

    listRecordings: async (query, signal) =>
      (
        await get(
          `${API_ROUTES.recordings}${toQueryString(query as Record<string, string | number | undefined>)}`,
          RecordingListSchema,
          signal,
        )
      ).items,
    getRecording: (id, signal) =>
      get(`${API_ROUTES.recordings}/${enc(id)}`, RecordingSchema, signal),
    deleteRecording: (id) => remove(`${API_ROUTES.recordings}/${enc(id)}`),
    recordingFileUrl: (id) => `${baseUrl}${API_ROUTES.recordings}/${enc(id)}/file`,
    retryRecordingTransfer: (id) =>
      send("POST", `${API_ROUTES.recordings}/${enc(id)}/retry`, RecordingSchema),
    checkRecordingStorage: (target) =>
      send("POST", `${API_ROUTES.recordingStorage}/check`, StorageCheckResultSchema, { target }),
    createRecordingStorageFolder: (target) =>
      send("POST", `${API_ROUTES.recordingStorage}/mkdir`, StorageCheckResultSchema, { target }),
    browseRecordingStorage: (path) =>
      send(
        "POST",
        `${API_ROUTES.recordingStorage}/browse`,
        StorageBrowseResultSchema,
        path === undefined ? {} : { path },
      ),
    auditExportUrl: (format, query) => {
      const filters: Record<string, string | undefined> = {
        ...(query as Record<string, string | undefined> | undefined),
      };
      delete filters.cursor;
      delete filters.limit;
      return `${baseUrl}${API_ROUTES.auditExport}${toQueryString({
        ...filters,
        format,
      })}`;
    },

    getLdapSettings: (signal) => get(API_ROUTES.ldap, LdapSettingsResponseSchema, signal),
    updateLdapSettings: (body) => send("PUT", API_ROUTES.ldap, LdapSettingsResponseSchema, body),
    testLdap: (body) => send("POST", API_ROUTES.ldapTest, LdapTestResultSchema, body),
    testLdapUser: (body) => send("POST", API_ROUTES.ldapTestUser, LdapTestResultSchema, body),

    getTlsStatus: (signal) => get(API_ROUTES.tls, TlsStatusSchema, signal),
    uploadCertificate: (body) => send("PUT", API_ROUTES.tlsCertificate, TlsStatusSchema, body),
    useSelfSignedCertificate: () => send("POST", API_ROUTES.tlsSelfSigned, TlsStatusSchema),
    tlsCertificateDownloadUrl: () => `${baseUrl}${API_ROUTES.tlsCertificateDownload}`,

    getBranding: (signal) => get(API_ROUTES.branding, BrandingSchema, signal),
    updateBranding: (body) => send("PUT", API_ROUTES.branding, BrandingSchema, body),
    resetBranding: () => request("DELETE", API_ROUTES.branding, BrandingSchema),
    resolveUrl: (path) => `${baseUrl}${path}`,

    trustRecordingStorageHostKey: async (connectionId, fingerprint) => {
      await send("POST", `${API_ROUTES.recordingStorage}/trust-host-key`, TrustOkSchema, {
        connectionId,
        fingerprint,
      });
    },
  };
}
