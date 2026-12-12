# Third-party notices

PitikaConsole includes, or its Docker image ships, the third-party software listed below. Each
part stays under its own licence; none of it is claimed as PitikaConsole's own work. Copyright
headers inside these components are kept unchanged.

PitikaEngine (`engine/`, the `pitika-engine` program and `packages/display`) is PitikaConsole's
own code. It uses the small Rust libraries listed in section 7 and contains no code from other
remote-display projects.

In the Docker image this file is at `/licenses/THIRD_PARTY_NOTICES.md`; the vendored browser
client's `LICENSE` and `NOTICE` are at `/licenses/remote-client/`, and the Nuclei and
nuclei-templates licences are at `/licenses/nuclei/` and `/licenses/nuclei-templates/`.

PitikaConsole's own code is © 2026 Bhaskar J Mudoi and licensed under the Apache License 2.0;
see `LICENSE` and `NOTICE` in the repository root (in the Docker image:
`/licenses/pitikaconsole/`). That licence covers only PitikaConsole's own code, not the
components below.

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

> **Written offer.** For at least three years after distributing the image, Bhaskar J Mudoi (the
> publisher of PitikaConsole) will provide, on request, a copy of the complete corresponding source
> code for the GPL-licensed components in the image, for no more than the cost of physically
> performing the distribution. Send requests by e-mail to bhaskarmudoi.bjm@gmail.com
> (profile: https://github.com/thebjm).

The Alpine Linux packages in the image (including BusyBox and the Samba client below, both GPL)
are unmodified Alpine packages; their sources are published by Alpine Linux at
https://gitlab.alpinelinux.org/alpine/aports and https://dl-cdn.alpinelinux.org/alpine/.

## 4. Vulnerability-scan engine (Nuclei 3.11.1) and checks (nuclei-templates 10.5.3) — MIT

The vulnerability scan feature runs the unmodified **Nuclei** engine, the official release
binary `nuclei_3.11.1_linux_<arch>.zip` from ProjectDiscovery's GitHub releases (checked against
the published SHA-256 sums when the image is built), with the community checks of the
**nuclei-templates** release `v10.5.3` (only the `http`, `network`, `ssl`, `javascript`,
`websocket`, `helpers` and `profiles` folders are copied). Neither is modified. Admins can
replace the checks with a newer nuclei-templates release (downloaded on request or uploaded);
that release stays under the same licence.

- Nuclei — https://github.com/projectdiscovery/nuclei (tag `v3.11.1`); licence: MIT, full text
  below and in `/licenses/nuclei/LICENSE.md` in the image. The binary is a statically linked Go
  program that includes Go modules under their own licences; the list is in the upstream
  repository's `go.mod` at that tag.
- nuclei-templates — https://github.com/projectdiscovery/nuclei-templates (tag `v10.5.3`);
  licence: MIT (same text, same copyright holder), in `/licenses/nuclei-templates/LICENSE.md`.
  Individual templates name their authors in their own `author:` field.

```
MIT License

Copyright (c) 2025 ProjectDiscovery, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 5. Runtime image packages

| Component                                             | Licence                                                                                | Source                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- | -------------------------------------------- |
| Node.js 22 (official `node` Alpine image)             | MIT, plus bundled third-party licences in `/usr/local/include/node` / Node's `LICENSE` | https://github.com/nodejs/node               |
| Alpine Linux base (musl, BusyBox, apk-tools)          | MIT / GPL-2.0                                                                          | https://gitlab.alpinelinux.org/alpine/aports |
| tini                                                  | MIT                                                                                    | https://github.com/krallin/tini              |
| Samba client (`smbclient`), for SMB recording storage | GPL-3.0-or-later                                                                       | https://www.samba.org/                       |
| ca-certificates                                       | MPL-2.0                                                                                | Alpine aports                                |

## 6. npm packages

The server and web app use npm packages listed in `pnpm-lock.yaml`, each under its own licence
(for example MIT, ISC, Apache-2.0, BSD). Notable runtime ones: Fastify, ws, zod, ssh2,
better-sqlite3 (bundles SQLite, public domain), libsodium-wrappers (ISC), Drizzle ORM, React,
xterm.js, dockview and ldapts (MIT). In the image their licence files ship inside
`/app/node_modules/<package>/`. To list them all:

```bash
pnpm licenses list --prod
```

## 7. Rust crates in PitikaEngine (`pitika-engine`)

The `pitika-engine` program (in the Docker image: `/opt/pitika-engine/pitika-engine`) is
statically linked with these crates from crates.io, at the versions pinned in `engine/Cargo.lock`.
Where a crate offers a choice of licences, PitikaConsole uses it under the MIT licence; the MIT
text below applies, with each crate's own copyright line.

| Crate            | Version | Licence (offered)         | Copyright                                                   | Source                                      |
| ---------------- | ------- | ------------------------- | ----------------------------------------------------------- | ------------------------------------------- |
| serde_json       | 1.0.157 | MIT OR Apache-2.0         | Erick Tryzelaar, David Tolnay                               | https://github.com/serde-rs/json            |
| serde_core       | 1.0.230 | MIT OR Apache-2.0         | Erick Tryzelaar, David Tolnay                               | https://github.com/serde-rs/serde           |
| itoa             | 1.0.19  | MIT OR Apache-2.0         | David Tolnay                                                | https://github.com/dtolnay/itoa             |
| zmij             | 1.0.23  | MIT                       | David Tolnay                                                | https://github.com/dtolnay/zmij             |
| memchr           | 2.8.4   | MIT OR Unlicense          | Copyright (c) 2015 Andrew Gallant                           | https://github.com/BurntSushi/memchr        |
| regex            | 1.13.2  | MIT OR Apache-2.0         | The Rust Project Developers, Andrew Gallant                 | https://github.com/rust-lang/regex          |
| regex-automata   | 0.4.19  | MIT OR Apache-2.0         | The Rust Project Developers, Andrew Gallant                 | https://github.com/rust-lang/regex          |
| regex-syntax     | 0.8.12  | MIT OR Apache-2.0         | The Rust Project Developers, Andrew Gallant                 | https://github.com/rust-lang/regex          |
| aho-corasick     | 1.1.5   | MIT OR Unlicense          | Andrew Gallant                                              | https://github.com/BurntSushi/aho-corasick  |
| flate2           | 1.1.11  | MIT OR Apache-2.0         | Copyright (c) 2014-2026 Alex Crichton                       | https://github.com/rust-lang/flate2-rs      |
| miniz_oxide      | 0.9.1   | MIT OR Zlib OR Apache-2.0 | Copyright (c) 2017 Frommi; 2017-2024 oyvindln               | https://github.com/Frommi/miniz_oxide       |
| adler2           | 2.0.1   | 0BSD OR MIT OR Apache-2.0 | Copyright (C) Jonas Schievink                               | https://github.com/oyvindln/adler2          |
| simd-adler32     | 0.3.10  | MIT                       | Copyright (c) 2021 Marvin Countryman                        | https://github.com/mcountryman/simd-adler32 |
| crc32fast        | 1.5.6   | MIT OR Apache-2.0         | Copyright (c) 2018 Sam Rijs, Alex Crichton and contributors | https://github.com/srijs/rust-crc32fast     |
| jpeg-decoder     | 0.3.2   | MIT OR Apache-2.0         | Copyright (c) 2016 The jpeg-decoder Developers              | https://github.com/image-rs/jpeg-decoder    |
| rustls           | 0.23.49 | Apache-2.0 OR ISC OR MIT  | Copyright (c) 2016 Joseph Birr-Pixton                       | https://github.com/rustls/rustls            |
| rustls-pki-types | 1.16.0  | MIT OR Apache-2.0         | Copyright (c) 2023 Dirkjan Ochtman                          | https://github.com/rustls/pki-types         |
| zeroize          | 1.9.2   | Apache-2.0 OR MIT         | Copyright (c) 2018-2026 The RustCrypto Project Developers   | https://github.com/RustCrypto/utils         |
| cfg-if           | 1.0.5   | MIT OR Apache-2.0         | Copyright (c) 2014 Alex Crichton                            | https://github.com/rust-lang/cfg-if         |
| once_cell        | 1.21.4  | MIT OR Apache-2.0         | Aleksey Kladov                                              | https://github.com/matklad/once_cell        |
| getrandom        | 0.2.17  | MIT OR Apache-2.0         | Copyright (c) 2018-2024 The rust-random Project Developers  | https://github.com/rust-random/getrandom    |
| libc             | 0.2.191 | MIT OR Apache-2.0         | Copyright (c) The Rust Project Developers                   | https://github.com/rust-lang/libc           |

The Rust standard library is compiled into the program as well (MIT OR Apache-2.0,
https://github.com/rust-lang/rust).

Added in E2 (VNC): the crates above from `flate2` down. Four more crates are used under the licence
they offer, which is not MIT:

| Crate         | Version  | Licence            | Copyright                                                                                               | Source                                       |
| ------------- | -------- | ------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| ring          | 0.17.14  | ISC AND Apache-2.0 | Copyright 2015-2025 Brian Smith; parts from BoringSSL (Apache-2.0 / ISC, noted at the top of each file) | https://github.com/briansmith/ring           |
| rustls-webpki | 0.103.17 | ISC                | Copyright 2015 Brian Smith                                                                              | https://github.com/rustls/webpki             |
| untrusted     | 0.9.0    | ISC                | Copyright 2015-2016 Brian Smith                                                                         | https://github.com/briansmith/untrusted      |
| subtle        | 2.6.1    | BSD-3-Clause       | Copyright (c) 2016-2024 Isis Agora Lovecruft; 2016-2017 Henry de Valence                                | https://github.com/dalek-cryptography/subtle |

The Apache License 2.0 is at https://www.apache.org/licenses/LICENSE-2.0 (see section 1). The ISC and BSD-3-Clause texts follow.

```text
ISC License

Permission to use, copy, modify, and/or distribute this software for any purpose with or without
fee is hereby granted, provided that the above copyright notice and this permission notice appear
in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHORS DISCLAIM ALL WARRANTIES WITH REGARD TO THIS
SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE
AUTHORS BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT,
NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE
OF THIS SOFTWARE.
```

```text
BSD 3-Clause License (subtle)

Redistribution and use in source and binary forms, with or without modification, are permitted
provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this list of conditions
   and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice, this list of
   conditions and the following disclaimer in the documentation and/or other materials provided
   with the distribution.
3. Neither the name of the copyright holder nor the names of its contributors may be used to
   endorse or promote products derived from this software without specific prior written
   permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR
IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND
FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR
CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER
IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT
OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or
substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT
OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
