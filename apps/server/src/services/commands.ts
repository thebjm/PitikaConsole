// Fixed command templates for the Services panel. Every name has already passed
// isValidServiceName(); it is still quoted here, so a pattern mistake cannot turn into shell
// syntax. Nothing a user types is ever run as a command.
import { isValidServiceName } from "@pitikaconsole/shared";
import type { ServiceAction, ServiceKind } from "@pitikaconsole/shared";
import { sudoPrefix } from "./sudo.js";
import type { SudoMode } from "./sudo.js";

export class ServiceNameError extends Error {
  override readonly name = "ServiceNameError";
}

export function assertServiceName(kind: ServiceKind, name: string): string {
  if (!isValidServiceName(kind, name)) {
    throw new ServiceNameError(`"${name.slice(0, 80)}" is not a valid ${kind} name.`);
  }
  return name;
}

/** POSIX single-quoting: the only special character inside '…' is ' itself. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/** A PowerShell single-quoted string literal (' is escaped by doubling). */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

// ───────────────────────────── systemd ─────────────────────────────

const C = "LC_ALL=C SYSTEMD_COLORS=0 SYSTEMD_PAGER=";

/** Loaded units (any state) and installed unit files, separated by a marker line. */
export const SYSTEMD_LIST_MARKER = "---PITIKA-UNIT-FILES---";
export function systemdListCommand(): string {
  return (
    `${C} systemctl list-units --type=service --all --no-legend --no-pager --plain; ` +
    `echo ${SYSTEMD_LIST_MARKER}; ` +
    `${C} systemctl list-unit-files --type=service --no-legend --no-pager`
  );
}

export const SYSTEMD_SHOW_PROPERTIES = [
  "Id",
  "Description",
  "LoadState",
  "ActiveState",
  "SubState",
  "UnitFileState",
  "UnitFilePreset",
  "Result",
  "MainPID",
  "ExecMainStartTimestamp",
  "ActiveEnterTimestamp",
  "InactiveEnterTimestamp",
  "NRestarts",
  "MemoryCurrent",
  "FragmentPath",
  "User",
] as const;

export const SYSTEMD_STATUS_MARKER = "---PITIKA-STATUS---";
/** `systemctl show` for the drawer, then `systemctl status` (exit 3 for stopped units is fine). */
export function systemdDetailsCommand(unit: string): string {
  const name = shellQuote(assertServiceName("systemd", unit));
  return (
    `${C} systemctl show --no-pager --property=${SYSTEMD_SHOW_PROPERTIES.join(",")} -- ${name}; ` +
    `echo ${SYSTEMD_STATUS_MARKER}; ` +
    `${C} systemctl status --no-pager --lines=0 -- ${name}; true`
  );
}

/** The password (if any) never appears here: `sudo -S` reads it from stdin. */
export function systemdActionCommand(unit: string, action: ServiceAction, sudo: SudoMode): string {
  const name = shellQuote(assertServiceName("systemd", unit));
  return `${C} ${sudoPrefix(sudo)}systemctl --no-ask-password ${action} -- ${name}`;
}

export function systemdLogsCommand(unit: string, sudo: SudoMode, lines: number): string {
  const name = shellQuote(assertServiceName("systemd", unit));
  return (
    `${C} ${sudoPrefix(sudo)}journalctl --no-pager --no-hostname -o short-iso ` +
    `-n ${String(Math.trunc(lines))} -f -u ${name}`
  );
}

// ───────────────────────────── Windows ─────────────────────────────

/**
 * Wrap a script for OpenSSH on Windows: whatever the default shell (cmd.exe or PowerShell),
 * `powershell -EncodedCommand` takes base64 UTF-16LE, so no quoting rules apply on the way.
 */
export function powershellCommand(script: string): string {
  const prelude = "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';";
  const encoded = Buffer.from(prelude + script, "utf16le").toString("base64");
  return `powershell -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

const SERVICE_FIELDS =
  "@{n='Name';e={$_.Name}},@{n='DisplayName';e={$_.DisplayName}}," +
  "@{n='Status';e={[string]$_.Status}},@{n='StartType';e={[string]$_.StartType}}";

/** All services as one JSON array. */
export function windowsListScript(): string {
  return (
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
    `$s=@(Get-Service | Select-Object ${SERVICE_FIELDS});` +
    "ConvertTo-Json -InputObject $s -Compress -Depth 2"
  );
}

export function windowsDetailsScript(name: string): string {
  const n = psQuote(assertServiceName("windows", name));
  return (
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
    `$g=Get-Service -Name ${n} | Select-Object ${SERVICE_FIELDS};` +
    // The allowlist has no quotes or backslashes, so the WQL literal needs no escaping.
    `$c=Get-CimInstance -ClassName Win32_Service -Filter ("Name='"+${n}+"'") | ` +
    "Select-Object Description,PathName,StartName,ProcessId,ExitCode,State,StartMode,DelayedAutoStart;" +
    "ConvertTo-Json -InputObject @{service=$g;cim=$c} -Compress -Depth 3"
  );
}

const WINDOWS_ACTION_CMDLET: Record<ServiceAction, string> = {
  start: "Start-Service",
  stop: "Stop-Service",
  restart: "Restart-Service",
};

/** One service, no -Force (dependent services are not stopped behind the user's back). */
export function windowsActionScript(name: string, action: ServiceAction): string {
  const n = psQuote(assertServiceName("windows", name));
  return `${WINDOWS_ACTION_CMDLET[action]} -Name ${n} -Confirm:$false`;
}

/** Marker lines the log loop prints so a closed pipe is noticed even when nothing happens. */
export const WINDOWS_HEARTBEAT = "#pitika-heartbeat";

/**
 * Windows services have no per-service log, so follow the Service Control Manager events in
 * the System log that name this service: the last `lines` from the past 7 days, then poll.
 */
export function windowsLogsScript(name: string, lines: number, pollSeconds = 3): string {
  const n = psQuote(assertServiceName("windows", name));
  const count = String(Math.trunc(lines));
  return [
    "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
    `$svc=Get-Service -Name ${n}`,
    "$keys=@($svc.Name,$svc.DisplayName)",
    "function Emit($e){ $m=($e.Message -replace '\\r?\\n',' '); " +
      "[Console]::Out.WriteLine(('{0:yyyy-MM-ddTHH:mm:sszzz} [{1}] {2}' -f $e.TimeCreated,$e.LevelDisplayName,$m)) }",
    "function Match($e){ foreach($k in $keys){ if($e.Message -and $e.Message.Contains($k)){ return $true } }; return $false }",
    "$since=(Get-Date).AddDays(-7)",
    "$f=@{LogName='System';ProviderName='Service Control Manager';StartTime=$since}",
    `$ev=@(Get-WinEvent -FilterHashtable $f -MaxEvents 2000 -ErrorAction SilentlyContinue | Where-Object { Match $_ } | Select-Object -First ${count})`,
    "[array]::Reverse($ev); foreach($e in $ev){ Emit $e }",
    "$last=if($ev.Count -gt 0){ $ev[-1].TimeCreated }else{ Get-Date }",
    "$beat=0",
    "while($true){",
    `  Start-Sleep -Seconds ${String(pollSeconds)}`,
    "  $f=@{LogName='System';ProviderName='Service Control Manager';StartTime=$last.AddMilliseconds(1)}",
    "  $new=@(Get-WinEvent -FilterHashtable $f -ErrorAction SilentlyContinue | Sort-Object TimeCreated)",
    "  foreach($e in $new){ $last=$e.TimeCreated; if(Match $e){ Emit $e } }",
    `  $beat++; if($beat -ge 10){ $beat=0; [Console]::Out.WriteLine('${WINDOWS_HEARTBEAT}') }`,
    "  [Console]::Out.Flush()",
    "}",
  ].join("\n");
}

// ───────────────────────────── Docker (Engine API paths) ─────────────────────────────

const id = (container: string) => encodeURIComponent(assertServiceName("docker", container));

export const dockerPaths = {
  list: () => "/containers/json?all=1",
  inspect: (container: string) => `/containers/${id(container)}/json`,
  action: (container: string, action: ServiceAction) =>
    `/containers/${id(container)}/${action}${action === "start" ? "" : "?t=10"}`,
  logs: (container: string, lines: number) =>
    `/containers/${id(container)}/logs?follow=1&stdout=1&stderr=1&timestamps=1&tail=${String(Math.trunc(lines))}`,
};

/** For error messages and audit rows. */
export function describeKind(kind: ServiceKind): string {
  return kind === "systemd" ? "systemd unit" : kind === "windows" ? "Windows service" : "container";
}
