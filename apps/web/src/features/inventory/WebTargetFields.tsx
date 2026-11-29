import { useState } from "react";
import type { ClipboardEvent, KeyboardEvent } from "react";
import {
  DEFAULT_WEB_SCHEME,
  WEB_DEFAULT_PORTS,
  WEB_SCHEMES,
  normalizeStartPage,
  resolveWebTarget,
  splitWebUrl,
} from "@pitikaconsole/shared";
import type { WebScheme } from "@pitikaconsole/shared";
import { Button, SelectField, TextField } from "../../components/ui";
import { parseOptionsText, patchOptionsText } from "./protocolOptions";

interface Props {
  optionsJson: string;
  /** The connection's Port field as typed ("" = the scheme's default). */
  port: string;
  /** The device's host, used when the connection does not override it. */
  deviceHost: string;
  onChange: (patch: { optionsJson?: string; port?: string }) => void;
}

function schemeOf(options: Record<string, unknown>): WebScheme {
  return options.scheme === "http" || options.scheme === "https"
    ? options.scheme
    : DEFAULT_WEB_SCHEME;
}

/**
 * Where a web tab points: scheme, host (the device's unless overridden) and start page. The port
 * is the connection's normal Port field. Values live in the same options JSON as the advanced
 * box, so the two never disagree. A full URL can be pasted to fill everything in at once.
 */
export function WebTargetFields({ optionsJson, port, deviceHost, onChange }: Props) {
  const [pasted, setPasted] = useState("");
  const [pasteNote, setPasteNote] = useState<{ ok: boolean; text: string } | null>(null);
  const options = parseOptionsText(optionsJson);
  if (options === null) return null;

  const scheme = schemeOf(options);
  const str = (key: string) => (typeof options[key] === "string" ? options[key] : "");

  const fillFrom = (raw: string) => {
    const parts = splitWebUrl(raw);
    if (parts === null) {
      setPasteNote({ ok: false, text: "That is not an http:// or https:// address." });
      return;
    }
    let json = patchOptionsText(optionsJson, "url", undefined);
    json = patchOptionsText(json, "scheme", parts.scheme);
    json = patchOptionsText(
      json,
      "host",
      parts.host === deviceHost.trim() || parts.host === "" ? undefined : parts.host,
    );
    json = patchOptionsText(
      json,
      "startPage",
      parts.startPage === "/" ? undefined : parts.startPage,
    );
    onChange({ optionsJson: json, port: parts.port === null ? "" : String(parts.port) });
    setPasted("");
    setPasteNote({ ok: true, text: "Filled in scheme, host, port and start page." });
  };

  const onScheme = (next: WebScheme) => {
    const json = patchOptionsText(optionsJson, "scheme", next);
    // A default port follows the scheme (80 ↔ 443); a port the user chose stays.
    const keepPort = port !== "" && Number(port) !== WEB_DEFAULT_PORTS[scheme];
    onChange({ optionsJson: json, ...(keepPort ? {} : { port: "" }) });
  };

  const host = str("host").trim() !== "" ? str("host").trim() : deviceHost.trim();
  let preview: { ok: boolean; text: string };
  if (host === "") {
    preview = { ok: false, text: "Enter the device's host above (or a host here)." };
  } else {
    const startPage = str("startPage");
    const normalizedStart = normalizeStartPage(startPage);
    const resolved = resolveWebTarget(
      {
        port: port === "" ? undefined : Number(port),
        options: {
          ...options,
          scheme,
          ...(normalizedStart !== null ? { startPage: normalizedStart } : {}),
        },
      },
      deviceHost.trim(),
    );
    preview =
      normalizedStart === null
        ? {
            ok: false,
            text: "Start page must be a path on the device, like /login or /#/dashboard",
          }
        : "error" in resolved
          ? { ok: false, text: resolved.error }
          : { ok: true, text: resolved.target.startUrl };
  }

  return (
    <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="Web address">
      <SelectField
        label="Scheme"
        value={scheme}
        onChange={(e) => {
          onScheme(e.target.value === "http" ? "http" : "https");
        }}
      >
        {WEB_SCHEMES.map((value) => (
          <option key={value} value={value}>
            {value}://
          </option>
        ))}
      </SelectField>
      <TextField
        label="Host (optional)"
        hint="Empty = the device's host"
        value={str("host")}
        placeholder={deviceHost.trim() !== "" ? deviceHost.trim() : "Device host"}
        onChange={(e) => {
          const value = e.target.value.trim();
          onChange({
            optionsJson: patchOptionsText(optionsJson, "host", value === "" ? undefined : value),
          });
        }}
      />
      <TextField
        label="Start page"
        value={str("startPage")}
        placeholder="/  e.g. /login or /#/dashboard"
        onChange={(e) => {
          const value = e.target.value;
          onChange({
            optionsJson: patchOptionsText(
              optionsJson,
              "startPage",
              value.trim() === "" ? undefined : value.trim(),
            ),
          });
        }}
        onBlur={(e) => {
          const normalized = normalizeStartPage(e.target.value);
          if (normalized !== null && normalized !== e.target.value) {
            onChange({
              optionsJson: patchOptionsText(
                optionsJson,
                "startPage",
                normalized === "/" ? undefined : normalized,
              ),
            });
          }
        }}
      />
      <div className="flex items-end gap-2 sm:col-span-3">
        <TextField
          label="Or paste a full URL"
          value={pasted}
          placeholder="http://10.10.9.175:3001/login"
          onChange={(e) => {
            setPasted(e.target.value);
            setPasteNote(null);
          }}
          onPaste={(e: ClipboardEvent<HTMLInputElement>) => {
            const text = e.clipboardData.getData("text");
            if (splitWebUrl(text) !== null) {
              e.preventDefault();
              fillFrom(text);
            }
          }}
          onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
            if (e.key === "Enter") {
              e.preventDefault();
              fillFrom(pasted);
            }
          }}
          className="flex-1"
        />
        <Button
          onClick={() => {
            fillFrom(pasted);
          }}
          disabled={pasted.trim() === ""}
        >
          Fill in
        </Button>
      </div>
      {pasteNote ? (
        <p
          role="status"
          className={`text-xs sm:col-span-3 ${pasteNote.ok ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}`}
        >
          {pasteNote.text}
        </p>
      ) : null}
      <p className="text-xs sm:col-span-3" data-testid="web-start-preview">
        <span className="text-slate-500">Opens: </span>
        <span className={preview.ok ? "font-mono break-all" : "text-amber-700 dark:text-amber-400"}>
          {preview.text}
        </span>
      </p>
    </fieldset>
  );
}
