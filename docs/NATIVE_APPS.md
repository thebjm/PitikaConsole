# Native apps (plan only: NOT STARTED)

Phase 7 starts only when the owner explicitly asks for it. Nothing in this document has been
built.

## Approach

- **Tauri v2** wraps `apps/web` for Windows, macOS, Linux and Android from one codebase.
  **Capacitor** is the fallback for Android if Tauri's mobile target blocks something.
- Native apps are **clients** of a PitikaConsole server. remote engine, SSH, SFTP, the reverse proxy and
  the vault stay on the server. The app never stores device credentials.
- The wrapper provides its own implementation of `apps/web/src/platform` (server URL picker,
  secure storage for the session only, deep links, notifications). The UI code is unchanged.

## What Phase 0 already does to make this possible

- Every feature goes through `/api/v1` REST + WebSocket routes, with shared zod schemas and a
  typed client in `packages/shared`.
- The server base URL comes from the platform layer (`VITE_PITIKA_SERVER_URL` or
  `<meta name="pitika-server-url">`), so the same bundle can target any server.
- Browser-specific code is isolated in `apps/web/src/platform/`.
- The layout is responsive and touch-friendly.

## Planned targets

| Target  | Artifact               | Notes                                                      |
| ------- | ---------------------- | ---------------------------------------------------------- |
| Windows | MSI (WiX)              | code signing certificate needed for SmartScreen reputation |
| macOS   | DMG                    | Apple Developer ID signing + notarization                  |
| Linux   | AppImage and .deb      |                                                            |
| Android | APK (sideload) and AAB | Play signing for AAB                                       |

## Planned layout

```
apps/desktop   Tauri v2 project (src-tauri/) loading apps/web's build
apps/mobile    Tauri v2 mobile target, or Capacitor if needed
```

## Open questions for when Phase 7 starts

- How the app trusts the server's self-signed or private-CA certificate (pinning it vs. importing it).
- Whether a native shell should keep a session cookie across restarts or always ask for login + MFA.
- Which signing identities the owner has (Windows, Apple, Play).
