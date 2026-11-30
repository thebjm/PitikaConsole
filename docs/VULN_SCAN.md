# Vulnerability scan (Nuclei)

PitikaConsole can check your own devices for known vulnerabilities, exposed admin panels, default
logins and weak TLS settings. It uses **Nuclei** (MIT, ProjectDiscovery) as the engine and the
community **nuclei-templates** (MIT) as the checks. Both are open source and unmodified. Their
notices are in [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) section 4 (in the image:
`/licenses/nuclei/` and `/licenses/nuclei-templates/`).

> **Only scan devices you own or are authorised to test.** A vulnerability scan sends many
> requests that look like attacks. Running one against systems you don't have permission for can
> be illegal. Each scan asks you to confirm this, and the confirmation is in the audit log.

Nmap is not used: its licence (NPSL, https://nmap.org/npsl/) does not allow bundling it in a
proprietary product or Docker image without a paid OEM licence.

## Versions

| Part             | Version  | Where it comes from                                                                               |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------- |
| Nuclei engine    | `3.11.1` | `nuclei_3.11.1_linux_<amd64\|arm64>.zip` from https://github.com/projectdiscovery/nuclei/releases |
| nuclei-templates | `10.5.3` | `v10.5.3` source archive from https://github.com/projectdiscovery/nuclei-templates                |

Both are downloaded **when the image is built** and checked against SHA-256 sums pinned in the
`Dockerfile` (build arguments `NUCLEI_*`). A wrong sum stops the build. At runtime nothing is
downloaded unless an admin asks for it.

- The engine sums are ProjectDiscovery's published `nuclei_<version>_checksums.txt`.
- GitHub doesn't publish a sum for a tag's source archive, so the templates sum was computed from
  the download when the version was pinned. On top of that, the engine runs **only templates that
  carry ProjectDiscovery's signature** (`-disable-unsigned-templates`), so a changed check would be
  skipped, not run.
- Only the `http`, `network`, `ssl`, `javascript` and `websocket` checks (plus `helpers` and
  `profiles`) are bundled. Cloud, code, file, headless, DNS and WHOIS checks don't apply to LAN
  devices and are never run.

To move to newer versions, change `NUCLEI_VERSION` / `NUCLEI_TEMPLATES_VERSION` and the matching
sums in the `Dockerfile` together, then rebuild. (Admins can also update just the checks from the
UI, below.)

## Using it

Open **user menu → Vulnerability scan** (admins and operators; viewers can't open it), or select
hosts in **Network discovery** and click **Vulnerability scan N selected**. The hosts and their
open ports are carried over.

1. Add targets: addresses (an IPv4 address or a name, optionally with ports) and/or inventory
   devices. A device is scanned on the ports of its connections. You only see and can pick
   devices you have access to (device access rules); the server checks this again.
2. Choose a profile:
   - **Quick**: critical and high (known CVEs, exposures, default logins).
   - **Standard**: low to critical.
   - **Custom**: pick severities (including info) and tags such as `cve`, `tech`, `panel`.
3. Rate limit (requests per second) and concurrency start at the admin defaults (50 and 10).
   Lower them for fragile devices such as printers, cameras or old switches.
4. Tick **"I own these devices or am authorised to test them"** and start.

The first part of every scan is **"Loading checks…"**: Nuclei reads and verifies several thousand
templates before it sends anything. That takes about one to two minutes on a small VM. Then the
progress bar counts requests. You can cancel at any time; the engine is stopped at once.

Results show severity, check (template), host:port, where it matched, CVE IDs, CVSS, description,
remediation and references. Filter by severity. **Export** a scan as CSV, JSON or a self-contained
HTML report. History is kept for 180 days by default (admins can change this); admins can delete
scans.

To look at a scan again, click **Open** (or anywhere on its row) in **History**: the results open
in their own **Scan results** tab, which comes back after a reload like other pages. The scan you
just started also has a **View results** / **Open in its own tab** button on its card. Failed,
cancelled and interrupted scans open too, with their error message and whatever was found before
they stopped. Long target lists are shortened in the history ("… +23 more"); hover for the full
list.

### Limits

- Up to 64 targets per scan and 32 ports per target. Each user runs one scan at a time and the
  server two; starting is rate-limited.
- Private addresses only (10/8, 172.16/12, 192.168/16, 100.64/10, 169.254/16, 127/8), the same as
  Network discovery. Names are resolved on the server and **every** address they resolve to must
  be private. Public addresses need the admin's "Allow public ranges" setting from discovery.
  IPv6, multicast and `0.0.0.0` are refused.
- Per-request timeout 6 s, at most 30 errors per host, and a time limit per scan (default 120
  minutes) after which the scan stops with what it found. At most 5000 findings are kept per scan.

## Intrusive checks

Templates tagged `dos`, `fuzz`, `fuzzing`, `intrusive`, `brute-force` or `bruteforce` can crash or
lock out a device. They are **always excluded**. An admin can allow them under **Vulnerability scan
→ Settings** (with a warning); even then they run only when the person starting a scan ticks
"Include intrusive checks" for that scan. Both the setting change and the scan are audited.

## Updating the checks (admins)

The bundled checks are read-only. An update is installed into the data folder
(`/data/vulnscan/templates`) and survives restarts and image upgrades; **Use built-in checks**
goes back to the bundled set. The version in use is shown at the top of the page.

- **Update checks** (online): off by default. Turn on "Allow online updates" first. It asks the
  GitHub API for the latest nuclei-templates release and downloads that tag's archive from
  GitHub only.
- **Upload templates archive** (offline): download a release's `.tar.gz` source archive on another
  computer, e.g. `https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/v10.5.3.tar.gz`,
  and upload it (max 200 MB): **Choose file…** picks the archive (its name and size are shown,
  **Remove** clears it), then **Upload** sends it. Nothing is uploaded until you press Upload.
  The version is read from the archive's folder name.

Archives are checked before anything is unpacked: only plain files and folders, no absolute
paths, no `..`, no links or devices, at most 1 GB unpacked and 200 000 entries. They are unpacked
without keeping owners, checked again, then switched in. Unsigned templates in an archive are
still never run.

## Development mode and hosts without Nuclei

Without the engine, the page stays visible but the form is greyed out with a hint. To try it in
development, download the engine and the checks and point the server at them:

```bash
mkdir -p ~/nuclei && cd ~/nuclei
curl -LO https://github.com/projectdiscovery/nuclei/releases/download/v3.11.1/nuclei_3.11.1_linux_amd64.zip
curl -LO https://github.com/projectdiscovery/nuclei/releases/download/v3.11.1/nuclei_3.11.1_checksums.txt
grep linux_amd64.zip nuclei_3.11.1_checksums.txt | sha256sum -c -
unzip nuclei_3.11.1_linux_amd64.zip nuclei
curl -L https://github.com/projectdiscovery/nuclei-templates/archive/refs/tags/v10.5.3.tar.gz | tar -xz
# then start the server with:
PITIKA_NUCLEI_PATH=~/nuclei/nuclei PITIKA_NUCLEI_TEMPLATES_DIR=~/nuclei/nuclei-templates-10.5.3 pnpm dev
```

The server checks for the engine at start and every 30 seconds while it is missing.

| Variable                      | Default  | Meaning                                         |
| ----------------------------- | -------- | ----------------------------------------------- |
| `PITIKA_NUCLEI_PATH`          | `nuclei` | Engine binary (image: `/opt/nuclei/bin/nuclei`) |
| `PITIKA_NUCLEI_TEMPLATES_DIR` | (none)   | Bundled checks (image: `/opt/nuclei/templates`) |

## How it runs (security)

- The engine is a child process started with an argument array, never through a shell, as the
  same unprivileged user as the server (`node`, uid 1000, in the image). Targets go in a temporary
  file, one validated `ip` or `ip:port` per line; tags must match `[a-z0-9._-]`.
- Its environment is reduced to `PATH`, a private `HOME` and cache folders under the server's
  vulnscan work folder; template
  downloads, update checks, the interactsh out-of-band service and redirects are turned off, and
  raw requests/responses are not stored.
- Output is read as JSON lines; text fields are length-capped before they are stored.
- Cancel sends SIGTERM, then SIGKILL after 5 seconds. Server shutdown stops every running scan,
  and scans that were running when the server stopped are marked interrupted at the next start.
- Audit events: `vulnscan.scan` (start, with targets, profile and the authorisation tick),
  `vulnscan.scan.finish`, `vulnscan.scan.cancel`, `vulnscan.delete`, `vulnscan.export`,
  `vulnscan.settings`, `vulnscan.templates.update/upload/revert`. No credentials are involved:
  scans never use vault secrets.

## Tested how

Automated tests use a fake `nuclei` script (findings, hang, failure). The real 3.11.1 engine with
the 10.5.3 checks was run once against a local test web server during development. The Docker
image build itself has not been run in CI.
