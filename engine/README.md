# PitikaEngine (`engine/`)

PitikaConsole's own remote-display engine, written in Rust. © 2026 Bhaskar J Mudoi, Apache-2.0
(see the repository's `LICENSE`). Status: **beta**. The Classic engine stays the default.

- `crates/pitika-protocol`: the wire format (`docs/ENGINE_PROTOCOL.md`).
- `crates/pitika-engine`: the `pitika-engine` program. The PitikaConsole server starts one
  `pitika-engine session` process per tab and talks to it over stdin/stdout.
- `rdp.rs` holds the `RdpBackend` slot: empty for now, filled by IronRDP (E3) and PitikaRDP (E6).

Decisions and phases: `docs/ENGINE_DECISIONS.md`.

## Build and test

The toolchain version is pinned in `rust-toolchain.toml` (rustup picks it up automatically).

```bash
cd engine
cargo fmt --all --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked
cargo build --release --locked
./target/release/pitika-engine --version
./target/release/pitika-engine --capabilities
```

The server's tests use the real binary when `PITIKA_TEST_ENGINE_BIN` points at it, and the Telnet
tests additionally talk to a real `busybox telnetd` when `PITIKA_TEST_BUSYBOX` points at a busybox
binary (or `busybox` is on `PATH`):

```bash
PITIKA_TEST_ENGINE_BIN=$PWD/target/release/pitika-engine PITIKA_TEST_BUSYBOX=/usr/bin/busybox \
  pnpm --filter @pitikaconsole/server exec vitest run src/pitikaengine
```

## Telnet options (E1)

`START.options` for `protocol: "telnet"` (from the connection's options):

| Option          | Meaning                                                           |
| --------------- | ----------------------------------------------------------------- |
| `terminalType`  | Sent in TERMINAL-TYPE (default `xterm`, upper-cased on the wire). |
| `usernameRegex` | Prompt that gets the user name (default `login:` / `username:`).  |
| `passwordRegex` | Prompt that gets the password (default `password:`).              |

Each value is typed at most once, during the first 60 seconds. Without a credential the user signs
in by hand in the terminal.

When you run the server with `pnpm dev`, it finds `engine/target/release/pitika-engine` (or
`target/debug`) on its own. The Docker image compiles the engine in its own stage and ships it
at `/opt/pitika-engine/pitika-engine`.

## Server settings

| Variable                                      | Default                                                                  | Meaning                                                   |
| --------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------- |
| `PITIKA_PITIKAENGINE_PATH`                    | image: `/opt/pitika-engine/pitika-engine`; dev: found in `engine/target` | Engine program.                                           |
| `PITIKA_PITIKAENGINE_MAX_SESSIONS`            | `50`                                                                     | PitikaEngine sessions at once, whole server.              |
| `PITIKA_PITIKAENGINE_MAX_SESSIONS_PER_USER`   | `5`                                                                      | PitikaEngine sessions at once, per user.                  |
| `PITIKA_PITIKAENGINE_CONNECT_TIMEOUT_SECONDS` | `15`                                                                     | How long the engine may take to reach the remote machine. |

The prefix is `PITIKA_PITIKAENGINE_` because `PITIKA_ENGINE_*` already configures the Classic
engine.
