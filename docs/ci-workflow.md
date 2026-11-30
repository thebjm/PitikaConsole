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

      - name: Build the all-in-one image
        run: docker build -t pitikaconsole/pitikaconsole:ci .

      - name: Trivy scan (all-in-one image)
        # Pinned by commit SHA: trivy-action tags were hijacked in March 2026 (CVE-2026-33634).
        uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
        with:
          version: v0.76.2
          image-ref: pitikaconsole/pitikaconsole:ci
          scanners: vuln
          severity: HIGH,CRITICAL
          ignore-unfixed: true
          # The bundled Nuclei binary is the unmodified upstream release (already the newest);
          # its Go libraries are not ours to patch, so it is reported in the next step instead.
          skip-dirs: /opt/nuclei
          exit-code: "1"

      - name: Trivy misconfiguration scan (Dockerfile)
        uses: aquasecurity/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25 # v0.36.0
        with:
          version: v0.76.2
          skip-setup-trivy: true
          scan-type: config
          scan-ref: Dockerfile
          severity: HIGH,CRITICAL
          exit-code: "1"

      - name: Trivy scan (bundled Nuclei binary, report only)
        # Upstream ProjectDiscovery release; findings are fixed by moving to a newer Nuclei release.
        run: trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 0 pitikaconsole/pitikaconsole:ci

      - name: Trivy scan (upstream remote engine image, report only)
        # The engine libraries in our image come from this upstream image and are not ours to patch; findings are reported without failing the build.
        run: |
          for image in guacamole/guacd:1.6.0; do
            docker pull "$image"
            trivy image --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 0 "$image"
          done
```
