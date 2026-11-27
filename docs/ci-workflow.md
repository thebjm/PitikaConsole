# CI workflow (copy)

This is an exact copy of `.github/workflows/ci.yml`. If GitHub rejects pushing files under
`.github/workflows/` from an integration, create that file in the GitHub web UI
(**Add file → Create new file**, path `.github/workflows/ci.yml`) and paste the block below.

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    name: Lint, typecheck, test, build, audit
    runs-on: ubuntu-24.04
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115 # v6.1.1
        # Version comes from "packageManager" in package.json.

      - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0
        with:
          node-version-file: .nvmrc
          cache: pnpm

      - name: Install
        run: pnpm install --frozen-lockfile

      - name: Lint (ESLint + Prettier)
        run: pnpm lint

      - name: Typecheck
        run: pnpm typecheck

      - name: Test
        run: pnpm test

      - name: Build
        run: pnpm build

      - name: Dependency audit
        run: pnpm audit --audit-level=high

  image-scan:
    name: Build and scan server image
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    needs: verify
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Validate Compose file
        run: docker compose -f deploy/docker-compose.yml config --quiet

      - name: Build server image
        run: docker build -f apps/server/Dockerfile -t pitikaconsole/server:ci .

      - name: Trivy scan (server image)
        # Pinned by commit SHA: trivy-action tags were hijacked in March 2026 (CVE-2026-33634).
        uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
        with:
          version: v0.76.2
          image-ref: pitikaconsole/server:ci
          scanners: vuln
          severity: HIGH,CRITICAL
          ignore-unfixed: true
          exit-code: "1"

      - name: Trivy misconfiguration scan (Dockerfile)
        uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
        with:
          version: v0.76.2
          skip-setup-trivy: true
          scan-type: config
          scan-ref: apps/server
          severity: HIGH,CRITICAL
          exit-code: "1"

      - name: Trivy scan (upstream guacd and Caddy images, report only)
        # Upstream images are not ours to patch; findings are reported without failing the build.
        run: |
          for image in guacamole/guacd:1.6.0 caddy:2.11.9-alpine; do
            docker pull "$image"
            trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 0 "$image"
          done
```
