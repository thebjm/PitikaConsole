import { useContext } from "react";
import type { ReactNode } from "react";
import {
  PITIKA_ENGINE_PROTOCOLS,
  RDP_KEYBOARD_LAYOUTS,
  TERMINAL_COLOR_SCHEMES,
} from "@pitikaconsole/shared";
import type { EngineChoice, Protocol } from "@pitikaconsole/shared";
import { SelectField, TextField } from "../../components/ui";
import { SessionContext } from "../../lib/session";
import { hasStructuredOptions, parseOptionsText, patchOptionsText } from "./protocolOptions";

interface Props {
  protocol: Protocol;
  optionsJson: string;
  onChange: (optionsJson: string) => void;
  /** Secret type of the connection's credential (SSH: decides if it can feed sudo). */
  credentialType?: "password" | "key" | "token" | null;
  /** True while the connection has not been saved yet (it gets the default engine). */
  isNew?: boolean;
  /** Settings → PitikaEngine → Default engine for new connections. */
  defaultEngine?: EngineChoice;
}

/**
 * Friendly fields for the RDP / VNC / Telnet options. They edit the same JSON as the advanced
 * box, so anything set there stays; unset fields fall back to the server defaults.
 */
export function ProtocolOptionsFields({
  protocol,
  optionsJson,
  onChange,
  credentialType = null,
  isNew = false,
  defaultEngine = "pitika",
}: Props) {
  // Context directly (not useHasRole) so the fields also render without a signed-in session.
  const session = useContext(SessionContext);
  const isAdmin = session?.user.role === "admin";
  const options = parseOptionsText(optionsJson);
  if (!hasStructuredOptions(protocol)) return null;
  if (options === null) {
    return (
      <p className="text-xs text-amber-700 sm:col-span-3 dark:text-amber-400">
        Fix the advanced options JSON to use the option fields.
      </p>
    );
  }
  const set = (key: string, value: unknown) => {
    onChange(patchOptionsText(optionsJson, key, value));
  };
  const str = (key: string) => (typeof options[key] === "string" ? options[key] : "");
  const num = (key: string) => (typeof options[key] === "number" ? String(options[key]) : "");
  const bool = (key: string, fallback: boolean) =>
    typeof options[key] === "boolean" ? options[key] : fallback;
  const setNumber = (key: string, raw: string) => {
    const digits = raw.replace(/\D/g, "");
    set(key, digits === "" ? undefined : Number(digits));
  };
  const check = (key: string, label: string, fallback: boolean, hint?: ReactNode) => (
    <label className="flex items-start gap-2 text-sm" key={key}>
      <input
        type="checkbox"
        className="mt-1"
        checked={bool(key, fallback)}
        onChange={(e) => {
          set(key, e.target.checked === fallback ? undefined : e.target.checked);
        }}
      />
      <span>
        {label}
        {hint ? <span className="block text-xs text-slate-500">{hint}</span> : null}
      </span>
    </label>
  );
  // Session recording is an admin decision; the server refuses the change from anyone else.
  const record = (
    <label className="flex items-start gap-2 text-sm" key="record">
      <input
        type="checkbox"
        className="mt-1"
        disabled={!isAdmin}
        checked={bool("record", false)}
        onChange={(e) => {
          set("record", e.target.checked ? true : undefined);
        }}
      />
      <span>
        Record sessions
        <span className="block text-xs text-slate-500">
          {isAdmin
            ? "Records what the screen or terminal shows (never keystrokes) when Recordings → Record sessions is “Per connection”. Users see a REC badge while recording."
            : "Only admins can change this."}
        </span>
      </span>
    </label>
  );
  const colorDepth = (
    <SelectField
      label="Colour depth"
      value={num("colorDepth")}
      onChange={(e) => {
        set("colorDepth", e.target.value === "" ? undefined : Number(e.target.value));
      }}
    >
      <option value="">Default (24-bit)</option>
      <option value="8">8-bit</option>
      <option value="16">16-bit</option>
      <option value="24">24-bit</option>
      <option value="32">32-bit</option>
    </SelectField>
  );

  // Engine choice: shown only for protocols PitikaEngine can carry (or when a connection already
  // asks for it, so it can be switched back). A saved connection without the option is Classic
  // (that is how every connection worked before PitikaEngine became the default); a new one
  // shows, and is saved with, the default from Settings → PitikaEngine.
  const engineCapable = (PITIKA_ENGINE_PROTOCOLS as readonly string[]).includes(protocol);
  const engine: EngineChoice =
    options.engine === "pitika" || options.engine === "classic"
      ? options.engine
      : isNew && engineCapable
        ? defaultEngine
        : "classic";
  const engineSelect =
    engineCapable || options.engine === "pitika" ? (
      <>
        <SelectField
          label="Engine"
          value={engine}
          onChange={(e) => {
            set("engine", e.target.value === "pitika" ? "pitika" : "classic");
          }}
        >
          <option value="pitika">PitikaEngine</option>
          <option value="classic">Classic</option>
        </SelectField>
        {engine === "pitika" ? (
          <p className="self-end text-xs text-slate-500 sm:col-span-2" data-testid="engine-hint">
            {protocol === "rdp" ? (
              <>
                PitikaEngine is PitikaConsole&apos;s own engine. This connection opens in
                PitikaConsole&apos;s own RDP viewer (TLS/NLA, keyboard, mouse, text and picture
                clipboard, resize, sound, File transfer drive, recording). Not on PitikaEngine yet:
                the console (admin) session, several monitors and printing; choose Classic for
                those. Security mode &ldquo;RDP&rdquo; is not available.
              </>
            ) : protocol === "vnc" ? (
              <>
                PitikaEngine is PitikaConsole&apos;s own engine. This connection opens in
                PitikaConsole&apos;s own VNC viewer, recorded like other sessions when Recordings
                say so. The clipboard carries text only.
              </>
            ) : (
              <>
                PitikaEngine is PitikaConsole&apos;s own engine. This connection opens in the same
                terminal as SSH, using the font and colours from Settings; font size, colour scheme
                and scrollback below apply to Classic only.
              </>
            )}
          </p>
        ) : (
          <p className="self-end text-xs text-slate-500 sm:col-span-2" data-testid="engine-hint">
            Classic is the older bundled engine, kept as a fallback.
          </p>
        )}
      </>
    ) : null;

  if (protocol === "ssh") {
    return (
      <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="SSH options">
        <SelectField
          label="Services panel"
          value={str("services")}
          onChange={(e) => {
            set("services", e.target.value === "" ? undefined : e.target.value);
          }}
        >
          <option value="">Auto (from OS type)</option>
          <option value="systemd">Linux systemd</option>
          <option value="windows">Windows services (OpenSSH)</option>
          <option value="off">Off</option>
        </SelectField>
        <div className="space-y-2 sm:col-span-2">
          {check(
            "sudo",
            "Use sudo for service actions and logs",
            false,
            "Runs systemctl start/stop/restart and journalctl through sudo. If sudo asks for a password, PitikaConsole asks you for it (used once, never saved).",
          )}
          {bool("sudo", false) ? (
            <label className="ml-6 flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-1"
                disabled={credentialType !== "password" && !bool("sudoUseCredential", false)}
                checked={bool("sudoUseCredential", false)}
                onChange={(e) => {
                  set("sudoUseCredential", e.target.checked ? true : undefined);
                }}
              />
              <span>
                Use the SSH credential&apos;s password for sudo
                <span className="block text-xs text-slate-500">
                  {credentialType === "password"
                    ? "The server gives sudo the saved login password, so you are not asked each time. It never reaches the browser."
                    : credentialType === "key"
                      ? "Not available with a key credential: you will be asked for the sudo password instead."
                      : "Pick a password credential for this connection to use this."}
                </span>
              </span>
            </label>
          ) : null}
          {record}
        </div>
      </fieldset>
    );
  }

  if (protocol === "docker") {
    const mode = str("mode") === "tcp-tls" ? "tcp-tls" : "ssh";
    return (
      <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="Docker options">
        <SelectField
          label="Reach Docker via"
          value={mode}
          onChange={(e) => {
            set("mode", e.target.value === "ssh" ? undefined : e.target.value);
          }}
        >
          <option value="ssh">SSH (this device&apos;s SSH login)</option>
          <option value="tcp-tls">TCP + TLS (daemon port)</option>
        </SelectField>
        {mode === "ssh" ? (
          <TextField
            label="Docker socket"
            value={str("socketPath")}
            placeholder="/var/run/docker.sock"
            hint="The SSH user must be allowed to use it (docker group)."
            onChange={(e) => {
              set("socketPath", e.target.value.trim() === "" ? undefined : e.target.value.trim());
            }}
            className="sm:col-span-2"
          />
        ) : (
          <>
            <div className="sm:col-span-2">
              {check(
                "ignoreCert",
                "Ignore certificate errors",
                false,
                "Only for your own daemon with a self-signed certificate.",
              )}
            </div>
            <label className="flex flex-col gap-1 text-sm sm:col-span-3">
              <span>CA certificate (PEM, optional)</span>
              <textarea
                rows={3}
                className="rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs dark:border-slate-600 dark:bg-slate-900"
                value={str("caCertPem")}
                placeholder="-----BEGIN CERTIFICATE-----"
                onChange={(e) => {
                  set("caCertPem", e.target.value.trim() === "" ? undefined : e.target.value);
                }}
              />
              <span className="text-xs text-slate-500">
                Port defaults to 2376. For client-certificate auth, pick a credential whose secret
                holds the client certificate and its private key (PEM, pasted together).
              </span>
            </label>
          </>
        )}
        {mode === "ssh" ? (
          <p className="text-xs text-slate-500 sm:col-span-3">
            Uses this device&apos;s first SSH connection with a credential (set
            &quot;sshConnectionId&quot; in the advanced options to pick another). No credential is
            needed on the Docker connection itself.
          </p>
        ) : null}
      </fieldset>
    );
  }

  if (protocol === "winrm") {
    const https = bool("useHttps", true);
    return (
      <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="WinRM options">
        <SelectField
          label="Transport"
          value={https ? "https" : "http"}
          onChange={(e) => {
            const toHttp = e.target.value === "http";
            const next = patchOptionsText(optionsJson, "useHttps", toHttp ? false : undefined);
            // Basic would send the password in the clear over HTTP: fall back to NTLM.
            onChange(toHttp ? patchOptionsText(next, "auth", undefined) : next);
          }}
        >
          <option value="https">HTTPS (port 5986)</option>
          <option value="http">HTTP, NTLM-encrypted (port 5985)</option>
        </SelectField>
        <SelectField
          label="Sign-in"
          value={str("auth") === "basic" ? "basic" : "ntlm"}
          onChange={(e) => {
            set("auth", e.target.value === "basic" ? "basic" : undefined);
          }}
        >
          <option value="ntlm">NTLM (local or domain account)</option>
          <option value="basic" disabled={!https}>
            Basic (local account, HTTPS only)
          </option>
        </SelectField>
        <p className="text-xs text-slate-500 sm:self-end">
          User name in the credential: COMPUTER\user, DOMAIN\user or user@domain. Kerberos is not
          supported.
        </p>
        {https ? (
          <>
            <div className="sm:col-span-3">
              {check(
                "ignoreCert",
                "Ignore certificate errors",
                false,
                "Only for your own machine with a self-signed certificate. Pasting its certificate below is safer.",
              )}
            </div>
            <label className="flex flex-col gap-1 text-sm sm:col-span-3">
              <span>Listener certificate or its CA (PEM, optional)</span>
              <textarea
                rows={3}
                className="rounded-md border border-slate-300 bg-white px-2 py-1 font-mono text-xs dark:border-slate-600 dark:bg-slate-900"
                value={str("caCertPem")}
                placeholder="-----BEGIN CERTIFICATE-----"
                onChange={(e) => {
                  set("caCertPem", e.target.value.trim() === "" ? undefined : e.target.value);
                }}
              />
              <span className="text-xs text-slate-500">
                See docs/WINRM.md for exporting the self-signed certificate from Windows.
              </span>
            </label>
          </>
        ) : (
          <p className="text-xs text-amber-700 sm:col-span-3 dark:text-amber-400">
            Plain HTTP: every message is encrypted with the NTLM session key, and anything that
            cannot be encrypted is refused. HTTPS is still recommended.
          </p>
        )}
      </fieldset>
    );
  }

  if (protocol === "web") {
    return (
      <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="Web options">
        <div className="sm:col-span-3">
          {check(
            "ignoreCert",
            "Ignore certificate errors",
            false,
            "For devices with a self-signed HTTPS certificate. Only tick this for your own devices.",
          )}
        </div>
        <TextField
          label="Host header (optional)"
          value={str("hostHeader")}
          placeholder="Usually leave empty"
          hint="Only for devices that insist on a specific host name (name-based virtual hosts). Leave empty normally."
          onChange={(e) => {
            set("hostHeader", e.target.value.trim() === "" ? undefined : e.target.value.trim());
          }}
          className="sm:col-span-2"
        />
        <p className="text-xs text-slate-500 sm:col-span-3">
          The tab stays on scheme://host:port above; other sites open outside it. A credential, if
          attached, is sent as HTTP basic auth by the server and never reaches the browser.
        </p>
      </fieldset>
    );
  }

  if (protocol === "rdp") {
    const ignoreCert = bool("ignoreCert", false);
    return (
      <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="RDP options">
        {engineSelect}
        <TextField
          label="Domain"
          value={str("domain")}
          placeholder="Optional, e.g. CORP"
          onChange={(e) => {
            set("domain", e.target.value === "" ? undefined : e.target.value);
          }}
        />
        <SelectField
          label="Security"
          value={str("security")}
          onChange={(e) => {
            set("security", e.target.value === "" ? undefined : e.target.value);
          }}
        >
          <option value="">Any (negotiate)</option>
          <option value="nla">NLA</option>
          <option value="tls">TLS</option>
          <option value="rdp">RDP (legacy)</option>
        </SelectField>
        {colorDepth}
        <TextField
          label="Width"
          inputMode="numeric"
          value={num("width")}
          placeholder="Auto (fit tab)"
          onChange={(e) => {
            setNumber("width", e.target.value);
          }}
        />
        <TextField
          label="Height"
          inputMode="numeric"
          value={num("height")}
          placeholder="Auto (fit tab)"
          onChange={(e) => {
            setNumber("height", e.target.value);
          }}
        />
        <SelectField
          label="Resize"
          value={str("resizeMethod")}
          onChange={(e) => {
            set("resizeMethod", e.target.value === "" ? undefined : e.target.value);
          }}
        >
          <option value="">Follow the tab live (default)</option>
          <option value="reconnect">Reconnect at the new size</option>
          <option value="none">Keep the first size and scale</option>
        </SelectField>
        <SelectField
          label="Keyboard layout (remote)"
          value={str("keyboardLayout")}
          onChange={(e) => {
            set("keyboardLayout", e.target.value === "" ? undefined : e.target.value);
          }}
        >
          <option value="">Default (en-us-qwerty)</option>
          {RDP_KEYBOARD_LAYOUTS.map((layout) => (
            <option key={layout} value={layout}>
              {layout}
            </option>
          ))}
        </SelectField>
        <div className="space-y-2 sm:col-span-3">
          {check(
            "ignoreCert",
            "Ignore the server certificate",
            false,
            "Only for machines you trust on your own network: the connection is still encrypted, but a man-in-the-middle would not be detected.",
          )}
          {ignoreCert ? (
            <p
              role="note"
              className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
            >
              Warning: certificate checks are off for this connection.
            </p>
          ) : null}
          {check("clipboard", "Clipboard sharing", true)}
          {check(
            "driveRedirection",
            "File transfer drive",
            false,
            "Shows a “PitikaConsole” drive on the remote computer; uploads land there and files put in its Download folder come to your browser. Emptied when the session ends.",
          )}
          {check("audio", "Play remote sound", true)}
          {check("console", "Admin console session (mstsc /admin)", false)}
          {record}
        </div>
        <details className="rounded border border-slate-200 px-3 py-2 sm:col-span-3 dark:border-slate-700">
          <summary className="cursor-pointer text-sm font-medium">
            Advanced: display, performance and clipboard
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <SelectField
              label="Clipboard line endings"
              value={str("normalizeClipboard")}
              onChange={(e) => {
                set("normalizeClipboard", e.target.value === "" ? undefined : e.target.value);
              }}
            >
              <option value="">Default</option>
              <option value="windows">Windows (CRLF)</option>
              <option value="unix">Unix (LF)</option>
              <option value="preserve">Keep as is</option>
            </SelectField>
            <div className="space-y-2 sm:col-span-3">
              {check(
                "certTofu",
                "Trust the certificate on first use",
                false,
                "Remembers the computer's certificate the first time and refuses a different one later. If certificate checks are turned off above, that setting wins. The remembered certificate is kept in temporary storage inside the container, so it is learned again after a restart.",
              )}
            </div>
            <fieldset className="space-y-2 sm:col-span-3" aria-label="Desktop experience">
              <legend className="text-xs font-semibold uppercase text-slate-500">
                Desktop experience (off by default for speed)
              </legend>
              {check("enableWallpaper", "Show wallpaper", false)}
              {check("enableTheming", "Visual themes", false)}
              {check("enableFontSmoothing", "Font smoothing (ClearType)", false)}
              {check("enableFullWindowDrag", "Show window contents while dragging", false)}
              {check("enableDesktopComposition", "Desktop composition (Aero)", false)}
              {check("enableMenuAnimations", "Menu animations", false)}
            </fieldset>
            <fieldset className="space-y-2 sm:col-span-3" aria-label="Performance">
              <legend className="text-xs font-semibold uppercase text-slate-500">
                Performance (only if the screen draws wrongly)
              </legend>
              {check("disableGfx", "Turn off the graphics pipeline (GFX)", false)}
              {check("disableGlyphCaching", "Turn off glyph caching", false)}
              {check("disableBitmapCaching", "Turn off bitmap caching", false)}
              {check("disableOffscreenCaching", "Turn off offscreen caching", false)}
            </fieldset>
          </div>
        </details>
      </fieldset>
    );
  }

  if (protocol === "vnc") {
    return (
      <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="VNC options">
        {engineSelect}
        {colorDepth}
        <SelectField
          label="Mouse pointer"
          value={str("cursor")}
          onChange={(e) => {
            set("cursor", e.target.value === "" ? undefined : e.target.value);
          }}
        >
          <option value="">Drawn in the browser (default)</option>
          <option value="remote">Drawn by the server</option>
        </SelectField>
        <SelectField
          label="Clipboard text encoding"
          value={str("clipboardEncoding")}
          onChange={(e) => {
            set("clipboardEncoding", e.target.value === "" ? undefined : e.target.value);
          }}
        >
          <option value="">Default (ISO 8859-1, basic Latin)</option>
          <option value="UTF-8">UTF-8</option>
          <option value="UTF-16">UTF-16</option>
          <option value="CP1252">Windows-1252</option>
        </SelectField>
        {engine === "pitika" ? (
          <SelectField
            label="Picture quality"
            value={num("jpegQuality")}
            onChange={(e) => {
              set("jpegQuality", e.target.value === "" ? undefined : Number(e.target.value));
            }}
          >
            <option value="">Exact (lossless, default)</option>
            <option value="8">High (JPEG for photos)</option>
            <option value="5">Medium (less bandwidth)</option>
            <option value="2">Low (slow networks)</option>
          </SelectField>
        ) : null}
        <div className="space-y-2 sm:col-span-3">
          {check("clipboard", "Clipboard sharing", true)}
          {check("readOnly", "View only (no keyboard or mouse)", false)}
          {engine === "pitika"
            ? check(
                "remoteResize",
                "Resize the remote screen to fit the tab",
                false,
                "PitikaEngine only, when the VNC server allows it. Off: the picture is scaled to fit.",
              )
            : null}
          {record}
        </div>
      </fieldset>
    );
  }

  return (
    <fieldset className="grid gap-3 sm:col-span-3 sm:grid-cols-3" aria-label="Telnet options">
      {engineSelect}
      <TextField
        label="Terminal type"
        value={str("terminalType")}
        placeholder="xterm"
        onChange={(e) => {
          set("terminalType", e.target.value === "" ? undefined : e.target.value);
        }}
      />
      <TextField
        label="Font size"
        inputMode="numeric"
        value={num("fontSize")}
        placeholder="12"
        onChange={(e) => {
          setNumber("fontSize", e.target.value);
        }}
      />
      <SelectField
        label="Colours"
        value={str("colorScheme")}
        onChange={(e) => {
          set("colorScheme", e.target.value === "" ? undefined : e.target.value);
        }}
      >
        <option value="">Default (gray-black)</option>
        {TERMINAL_COLOR_SCHEMES.map((scheme) => (
          <option key={scheme} value={scheme}>
            {scheme}
          </option>
        ))}
      </SelectField>
      <TextField
        label="Username prompt regex"
        value={str("usernameRegex")}
        placeholder="Remote engine default"
        onChange={(e) => {
          set("usernameRegex", e.target.value === "" ? undefined : e.target.value);
        }}
      />
      <TextField
        label="Password prompt regex"
        value={str("passwordRegex")}
        placeholder="Remote engine default"
        onChange={(e) => {
          set("passwordRegex", e.target.value === "" ? undefined : e.target.value);
        }}
      />
      <TextField
        label="Scrollback lines"
        inputMode="numeric"
        value={num("scrollback")}
        placeholder="1000"
        onChange={(e) => {
          setNumber("scrollback", e.target.value);
        }}
      />
      <div className="space-y-2 sm:col-span-3">
        {check("clipboard", "Clipboard sharing", true)}
        {record}
      </div>
    </fieldset>
  );
}
