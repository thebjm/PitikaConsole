# Third-party notices

PitikaConsole includes, or its Docker image ships, the third-party software listed below. Each
part stays under its own licence; none of it is claimed as PitikaConsole's own work. Copyright
headers inside these components are kept unchanged.

In the Docker image this file is at `/licenses/THIRD_PARTY_NOTICES.md`; the vendored browser
client's `LICENSE` and `NOTICE` are at `/licenses/remote-client/`.

The licence of PitikaConsole's own code is set by its owner; see the "Licence" section of
`README.md`.

---

## 1. Remote engine (Apache Guacamole server, `guacd`) — Apache License 2.0

The remote engine that handles RDP, VNC and Telnet is the unmodified **guacd 1.6.0** from the
Apache Guacamole project, copied from the official `guacamole/guacd:1.6.0` Docker image together
with the libraries it was built with. "PitikaConsole Remote Engine" is only how PitikaConsole
refers to it; it is not a fork or a rename of the upstream software.

- Upstream: https://guacamole.apache.org/ — source: https://github.com/apache/guacamole-server
  (tag `1.6.0`)
- Licence: Apache License 2.0, https://www.apache.org/licenses/LICENSE-2.0 (full text also in
  `packages/remote-client/LICENSE`)
- NOTICE (reproduced as required by section 4(d) of the licence):

```
Apache Guacamole

Copyright 2020 The Apache Software Foundation


This product includes software developed at
The Apache Software Foundation (http://www.apache.org/).
```

Apache Guacamole, Guacamole, Apache and the Apache feather logo are trademarks of The Apache
Software Foundation. PitikaConsole is not affiliated with or endorsed by the ASF.

## 2. Browser remote-display client (guacamole-common-js 1.6.0) — Apache License 2.0

`packages/remote-client/index.js` is the unmodified guacamole-common-js 1.6.0 browser library
(Apache Guacamole project), vendored into this repository. Its `LICENSE` and `NOTICE` files are
kept, unchanged, next to it in `packages/remote-client/`.

- Source: https://github.com/apache/guacamole-client (tag `1.6.0`, `guacamole-common-js`)
- NOTICE:

```
Apache Guacamole

Copyright 2020 The Apache Software Foundation


This product includes software developed at
The Apache Software Foundation (https://www.apache.org/).
```

## 3. Libraries bundled with the remote engine

These come inside the official `guacamole/guacd:1.6.0` image (built by the Apache Guacamole
project's Dockerfile from each project's latest release tag at the time that image was built) and
are copied into the PitikaConsole image unchanged, under `/opt/guacamole` and `/opt/engine/sys`.
The exact Alpine Linux 3.18 package names the engine depends on are listed in the image at
`/opt/engine/DEPENDENCIES`; `ls /opt/guacamole/lib` shows the bundled library versions.

| Component                                                  | Used for                                      | Licence                        | Source                                                     |
| ---------------------------------------------------------- | --------------------------------------------- | ------------------------------ | ---------------------------------------------------------- |
| FreeRDP 2.x                                                | RDP                                           | Apache-2.0                     | https://github.com/FreeRDP/FreeRDP                         |
| libvncclient (LibVNCServer project)                        | VNC                                           | **GPL-2.0-or-later**           | https://github.com/LibVNC/libvncserver                     |
| libssh2                                                    | SFTP inside RDP/VNC sessions                  | BSD-3-Clause                   | https://github.com/libssh2/libssh2                         |
| libtelnet                                                  | Telnet                                        | Public domain                  | https://github.com/seanmiddleditch/libtelnet               |
| libwebsockets                                              | Kubernetes protocol support in guacd (unused) | MIT                            | https://github.com/warmcat/libwebsockets                   |
| OpenSSL 1.1 (openssl1.1-compat)                            | TLS for RDP/VNC                               | OpenSSL / SSLeay licence       | https://www.openssl.org/source/                            |
| Cairo, Pango, GLib, HarfBuzz, Fontconfig, FreeType, Pixman | drawing, text                                 | LGPL-2.1 / MPL-1.1 / MIT-style | https://gitlab.alpinelinux.org/alpine/aports (3.18-stable) |
| libjpeg-turbo, libpng, libwebp, zlib                       | images, compression                           | IJG / BSD-style / zlib         | as above                                                   |
| MIT Kerberos (krb5)                                        | RDP NLA                                       | MIT                            | as above                                                   |
| PulseAudio client libraries                                | VNC audio                                     | LGPL-2.1-or-later              | as above                                                   |
| util-linux (libuuid)                                       | ids                                           | BSD-3-Clause                   | as above                                                   |
| musl libc (engine's own copy)                              | C library                                     | MIT                            | https://musl.libc.org/                                     |
| DejaVu, Liberation, Terminus fonts                         | Telnet text                                   | Bitstream Vera / OFL-1.1       | as above                                                   |

### Source availability for GPL-licensed parts

libvncclient is licensed under the GNU General Public License, version 2 or later. The complete
corresponding source code of the libvncclient build shipped in the image is the LibVNCServer
release tag the upstream `guacamole/guacd:1.6.0` image was built from, available at
https://github.com/LibVNC/libvncserver/releases, built with the unmodified build script in
https://github.com/apache/guacamole-server/blob/1.6.0/src/guacd-docker/bin/autobuild.sh and the
options in https://github.com/apache/guacamole-server/blob/1.6.0/Dockerfile.

> **Written offer (to be completed by whoever publishes the image).** For at least three years
> after distributing the image, the publisher will provide, on request, a copy of the complete
> corresponding source code for the GPL-licensed components in the image, for no more than the
> cost of physically performing the distribution. Contact: `<add a contact e-mail here before
publishing the image>`.

The Alpine Linux packages in the image (including BusyBox and the Samba client below, both GPL)
are unmodified Alpine packages; their sources are published by Alpine Linux at
https://gitlab.alpinelinux.org/alpine/aports and https://dl-cdn.alpinelinux.org/alpine/.

## 4. Runtime image packages

| Component                                             | Licence                                                                                | Source                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------- |
| Node.js 22 (official `node` Alpine image)             | MIT, plus bundled third-party licences in `/usr/local/include/node` / Node's `LICENSE` | https://github.com/nodejs/node               |
| Alpine Linux base (musl, BusyBox, apk-tools)          | MIT / GPL-2.0                                                                          | https://gitlab.alpinelinux.org/alpine/aports |
| tini                                                  | MIT                                                                                    | https://github.com/krallin/tini              |
| Samba client (`smbclient`), for SMB recording storage | GPL-3.0-or-later                                                                       | https://www.samba.org/                       |
| ca-certificates                                       | MPL-2.0                                                                                | Alpine aports                                |

## 5. npm packages

The server and web app use npm packages listed in `pnpm-lock.yaml`, each under its own licence
(for example MIT, ISC, Apache-2.0, BSD). Notable runtime ones: Fastify, ws, zod, ssh2,
better-sqlite3 (bundles SQLite, public domain), libsodium-wrappers (ISC), Drizzle ORM, React,
xterm.js, dockview and ldapts (MIT). In the image their licence files ship inside
`/app/node_modules/<package>/`. To list them all:

```bash
pnpm licenses list --prod
```
