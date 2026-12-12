# CI change for PitikaEngine (apply on the GitHub website)

The GitHub integration Muse uses cannot edit files under `.github/workflows/` (GitHub answers
403), so this change has to be made in the browser:

1. Open https://github.com/thebjm/PitikaConsole/blob/main/.github/workflows/ci.yml (or the same
   file on the PR branch) and click the pencil (**Edit this file**).
2. Paste the job below **between the `verify` job and the `image-scan` job** — that is, directly
   above the line `  image-scan:`. Keep the two-space indentation exactly as shown.
3. **Commit changes…** → commit directly to the branch you are on.

Nothing else in `ci.yml` needs to change: the existing `verify` job already builds and tests the
new `packages/display` package (root `build:shared`, `pnpm -r test`, `pnpm -r build`), and its
server tests skip the real-binary checks when no engine is built. The `image-scan` job builds
the Dockerfile, which now compiles PitikaEngine in its own stage.

```yaml
engine:
  name: PitikaEngine (Rust) build and tests
  runs-on: ubuntu-24.04
  timeout-minutes: 20
  steps:
    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      with:
        persist-credentials: false

    - name: Rust toolchain (version from engine/rust-toolchain.toml)
      working-directory: engine
      run: |
        rustup show active-toolchain || rustup toolchain install
        rustup component add rustfmt clippy
        rustc --version
        cargo --version

    - name: Format
      working-directory: engine
      run: cargo fmt --all --check

    - name: Clippy
      working-directory: engine
      run: cargo clippy --all-targets --locked -- -D warnings

    - name: Test
      working-directory: engine
      run: cargo test --locked

    - name: Release build
      working-directory: engine
      run: |
        cargo build --release --locked
        ./target/release/pitika-engine --version
        ./target/release/pitika-engine --capabilities

    - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1

    - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
      with:
        node-version-file: .nvmrc
        cache: pnpm

    - name: Real Telnet and VNC servers for the engine tests
      run: |
        sudo apt-get update
        sudo apt-get install -y busybox-static tigervnc-standalone-server x11vnc xvfb

    - name: Server ⇄ real engine tests
      env:
        PITIKA_TEST_ENGINE_BIN: ${{ github.workspace }}/engine/target/release/pitika-engine
        PITIKA_TEST_BUSYBOX: /usr/bin/busybox
        PITIKA_TEST_XVNC: /usr/bin/Xvnc
        PITIKA_TEST_X11VNC: /usr/bin/x11vnc
      run: |
        pnpm install --frozen-lockfile
        pnpm build:shared
        pnpm --filter @pitikaconsole/server exec vitest run src/pitikaengine
```

The last step runs the server's engine tests against the binary built in the same job, so the
"REAL pitika-engine binary" tests run on every PR instead of being skipped.

From E2 the same job also installs TigerVNC (`Xvnc`) and `x11vnc` with `Xvfb`, so the real VNC
tests in `apps/server/src/pitikaengine/vnc.integration.test.ts` run too (they are skipped when `Xvnc`/`x11vnc`
are neither on `PATH` nor given by `PITIKA_TEST_XVNC`/`PITIKA_TEST_X11VNC`). The pixel-by-pixel checker
`engine/scripts/vnc_check.py` is a manual tool (needs `python3-pil` and `python3-tk`) and is not
part of CI.
