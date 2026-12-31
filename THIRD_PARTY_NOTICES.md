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

PitikaConsole's own code is © 2026–2027 Bhaskar J Mudoi and licensed under the Apache License 2.0;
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

Added in E3 (RDP, through the IronRDP library by Devolutions): the 198 crates below, at the versions
in `engine/Cargo.lock`, as linked into the Linux (musl) build. Licence choice: MIT where offered;
otherwise Apache-2.0 (cryptoki, cryptoki-sys, flagset, and yuv under its Apache-2.0 option), ISC
(libloading, iso7816-tlv), BSD-3-Clause (curve25519-dalek, ed25519-dalek, x25519-dalek; the BSD
3-Clause text below applies with their copyright line) or Unicode-3.0 (the ICU4X `icu_*`, `zero*`,
`yoke*`, `litemap`, `tinystr`, `writeable` and `potential_utf` crates; text below). `libz-sys`
builds the zlib C library (Copyright (C) 1995-2026 Jean-loup Gailly and Mark Adler, zlib licence,
text below) into the program. None of this code is copied into PitikaConsole's own source: the
crates are used as libraries, behind PitikaEngine's `RdpBackend` interface.

| Crate                   | Version      | Licence (offered)                 | Copyright                                                                                  | Source                                                                            |
| ----------------------- | ------------ | --------------------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| aead                    | 0.6.1        | MIT OR Apache-2.0                 | Copyright (c) 2019-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/traits                                              |
| aes                     | 0.9.4        | MIT OR Apache-2.0                 | Copyright (c) 2018-2024 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/block-ciphers                                       |
| aes-gcm                 | 0.11.1       | Apache-2.0 OR MIT                 | Copyright (c) 2019-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/AEADs                                               |
| aes-kw                  | 0.3.1        | MIT OR Apache-2.0                 | Copyright (c) 2021-2022 RustCrypto Developers                                              | https://github.com/RustCrypto/key-wraps                                           |
| asn1-rs                 | 0.7.2        | MIT OR Apache-2.0                 | Copyright (c) 2017 Pierre Chifflier                                                        | https://github.com/rusticata/asn1-rs.git                                          |
| asn1-rs-derive          | 0.6.0        | MIT OR Apache-2.0                 | Copyright (c) 2017 Pierre Chifflier                                                        | https://github.com/rusticata/asn1-rs.git                                          |
| asn1-rs-impl            | 0.2.0        | MIT OR Apache-2.0                 | Pierre Chifflier                                                                           | https://github.com/rusticata/asn1-rs.git                                          |
| async-recursion         | 1.2.0        | MIT OR Apache-2.0                 | Robert Usher                                                                               | https://github.com/dcchut/async-recursion                                         |
| base16ct                | 1.0.0        | Apache-2.0 OR MIT                 | Copyright (c) 2014 Steve "Sc00bz" Thomas (steve at tobtu dot com)                          | https://github.com/RustCrypto/formats                                             |
| base64                  | 0.22.1       | MIT OR Apache-2.0                 | Copyright (c) 2015 Alice Maz                                                               | https://github.com/marshallpierce/rust-base64                                     |
| base64                  | 0.23.1       | MIT OR Apache-2.0                 | Copyright (c) 2025 Alice Maz, Marshall Pierce                                              | https://github.com/marshallpierce/rust-base64                                     |
| base64ct                | 1.8.3        | Apache-2.0 OR MIT                 | Copyright (c) 2014 Steve "Sc00bz" Thomas (steve at tobtu dot com)                          | https://github.com/RustCrypto/formats                                             |
| bit_field               | 0.10.4       | MIT OR Apache-2.0                 | Copyright (c) 2016 Philipp Oppermann                                                       | https://github.com/phil-opp/rust-bit-field                                        |
| bitflags                | 2.13.2       | MIT OR Apache-2.0                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/bitflags/bitflags                                              |
| bitvec                  | 1.1.1        | MIT                               | Copyright (c) 2018 myrrlyn (Alexander Payne)                                               | https://github.com/bitvecto-rs/bitvec                                             |
| block-buffer            | 0.10.4       | MIT OR Apache-2.0                 | Copyright (c) 2018-2019 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| block-buffer            | 0.12.2       | MIT OR Apache-2.0                 | Copyright (c) 2018-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| block-padding           | 0.4.2        | MIT OR Apache-2.0                 | Copyright (c) 2018-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| bytemuck                | 1.25.2       | Zlib OR Apache-2.0 OR MIT         | Copyright (c) 2019 Daniel "Lokathor" Gee.                                                  | https://github.com/Lokathor/bytemuck                                              |
| byteorder               | 1.5.1        | Unlicense OR MIT                  | Copyright (c) 2015 Andrew Gallant                                                          | https://github.com/BurntSushi/byteorder                                           |
| bytes                   | 1.12.2       | MIT                               | Copyright (c) 2018 Carl Lerche                                                             | https://github.com/tokio-rs/bytes                                                 |
| cbc                     | 0.2.1        | MIT OR Apache-2.0                 | Copyright (c) 2018-2022 RustCrypto Developers                                              | https://github.com/RustCrypto/block-modes                                         |
| chacha20                | 0.10.2       | MIT OR Apache-2.0                 | Copyright (c) 2019-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/stream-ciphers                                      |
| cipher                  | 0.5.2        | MIT OR Apache-2.0                 | Copyright (c) 2016-2025 RustCrypto Developers                                              | https://github.com/RustCrypto/traits                                              |
| cmov                    | 0.5.4        | Apache-2.0 OR MIT                 | Copyright (c) 2022-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| const-oid               | 0.10.3       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| const-oid               | 0.9.6        | Apache-2.0 OR MIT                 | Copyright (c) 2020-2022 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats/tree/master/const-oid                       |
| cpubits                 | 0.1.1        | MIT OR Apache-2.0                 | Copyright (c) 2023-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| cpufeatures             | 0.3.2        | MIT OR Apache-2.0                 | Copyright (c) 2020-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| crypto-bigint           | 0.7.12       | Apache-2.0 OR MIT                 | Copyright (c) 2021-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/crypto-bigint                                       |
| crypto-common           | 0.1.7        | MIT OR Apache-2.0                 | Copyright (c) 2021 RustCrypto Developers                                                   | https://github.com/RustCrypto/traits                                              |
| crypto-common           | 0.2.2        | MIT OR Apache-2.0                 | Copyright (c) 2021-2026 RustCrypto Developers                                              | https://github.com/RustCrypto/traits                                              |
| crypto-mac              | 0.11.0       | MIT OR Apache-2.0                 | Copyright (c) 2017 Artyom Pavlov                                                           | https://github.com/RustCrypto/traits                                              |
| crypto-primes           | 0.7.2        | Apache-2.0 OR MIT                 | Copyright 2022-* Bogdan Opanchuk                                                           | https://github.com/entropyxyz/crypto-primes                                       |
| cryptoki                | 0.12.1       | Apache-2.0                        | Contributors to the Parsec project                                                         | https://github.com/parallaxsecond/rust-cryptoki                                   |
| cryptoki-sys            | 0.5.0        | Apache-2.0                        | Contributors to the Parsec project                                                         | https://github.com/parallaxsecond/rust-cryptoki                                   |
| ctr                     | 0.10.1       | MIT OR Apache-2.0                 | Copyright (c) 2018-2022 RustCrypto Developers                                              | https://github.com/RustCrypto/block-modes                                         |
| ctutils                 | 0.4.9        | Apache-2.0 OR MIT                 | Copyright (c) 2025-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| curve25519-dalek        | 5.1.0        | BSD-3-Clause                      | Copyright (c) 2016-2021 isis agora lovecruft. All rights reserved.                         | https://github.com/dalek-cryptography/curve25519-dalek/tree/main/curve25519-dalek |
| curve25519-dalek-derive | 0.1.1        | MIT OR Apache-2.0                 | The curve25519-dalek-derive developers                                                     | https://github.com/dalek-cryptography/curve25519-dalek                            |
| der                     | 0.7.10       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2023 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats/tree/master/der                             |
| der                     | 0.8.3        | Apache-2.0 OR MIT                 | Copyright (c) 2020-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| der-parser              | 10.0.0       | MIT OR Apache-2.0                 | Copyright (c) 2017 Pierre Chifflier                                                        | https://github.com/rusticata/der-parser.git                                       |
| der_derive              | 0.8.0        | Apache-2.0 OR MIT                 | Copyright (c) 2020-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| deranged                | 0.5.9        | MIT OR Apache-2.0                 | Copyright 2024 Jacob Pratt et al.                                                          | https://github.com/jhpratt/deranged                                               |
| des                     | 0.9.0        | MIT OR Apache-2.0                 | Copyright 2017 Gulshan Singh                                                               | https://github.com/RustCrypto/block-ciphers                                       |
| digest                  | 0.10.7       | MIT OR Apache-2.0                 | Copyright (c) 2017 Artyom Pavlov                                                           | https://github.com/RustCrypto/traits                                              |
| digest                  | 0.11.3       | MIT OR Apache-2.0                 | Copyright (c) 2017-2025 RustCrypto Developers                                              | https://github.com/RustCrypto/traits                                              |
| displaydoc              | 0.2.7        | MIT OR Apache-2.0                 | Jane Lusby                                                                                 | https://github.com/yaahc/displaydoc                                               |
| ecdsa                   | 0.17.1       | Apache-2.0 OR MIT                 | Copyright 2018-2022 RustCrypto Developers                                                  | https://github.com/RustCrypto/signatures                                          |
| ed25519                 | 3.0.0        | Apache-2.0 OR MIT                 | Copyright 2018-2022 RustCrypto Developers                                                  | https://github.com/RustCrypto/signatures                                          |
| ed25519-dalek           | 3.0.0        | BSD-3-Clause                      | Copyright (c) 2017-2019 isis agora lovecruft. All rights reserved.                         | https://github.com/dalek-cryptography/curve25519-dalek/tree/main/ed25519-dalek    |
| elliptic-curve          | 0.14.3       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2026 RustCrypto Developers                                              | https://github.com/RustCrypto/traits                                              |
| ff                      | 0.14.0       | MIT OR Apache-2.0                 | Copyright (c) 2017 Sean Bowe                                                               | https://github.com/zkcrypto/ff                                                    |
| flagset                 | 0.4.7        | Apache-2.0                        | Nathaniel McCallum                                                                         | https://github.com/enarx/flagset                                                  |
| form_urlencoded         | 1.2.3        | MIT OR Apache-2.0                 | Copyright (c) 2013-2016 The rust-url developers                                            | https://github.com/servo/rust-url                                                 |
| funty                   | 2.0.0        | MIT                               | Copyright (c) 2020 myrrlyn (Alexander Payne)                                               | https://github.com/myrrlyn/funty                                                  |
| generic-array           | 0.14.7       | MIT                               | Copyright (c) 2015 Bartłomiej Kamiński                                                     | https://github.com/fizyk20/generic-array.git                                      |
| getrandom               | 0.3.4        | MIT OR Apache-2.0                 | Copyright (c) 2018-2025 The rust-random Project Developers                                 | https://github.com/rust-random/getrandom                                          |
| getrandom               | 0.4.4        | MIT OR Apache-2.0                 | Copyright (c) 2018-2026 The rust-random Project Developers                                 | https://github.com/rust-random/getrandom                                          |
| ghash                   | 0.6.0        | Apache-2.0 OR MIT                 | Copyright (c) 2019-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/universal-hashes                                    |
| group                   | 0.14.0       | MIT OR Apache-2.0                 | Sean Bowe, Jack Grigg                                                                      | https://github.com/zkcrypto/group                                                 |
| hash32                  | 0.2.1        | MIT OR Apache-2.0                 | Copyright (c) 2018 Jorge Aparicio                                                          | https://github.com/japaric/hash32                                                 |
| heapless                | 0.7.17       | MIT OR Apache-2.0                 | Copyright (c) 2017 Jorge Aparicio                                                          | https://github.com/japaric/heapless                                               |
| hex                     | 0.4.3        | MIT OR Apache-2.0                 | Copyright (c) 2013-2014 The Rust Project Developers.                                       | https://github.com/KokaKiwi/rust-hex                                              |
| hkdf                    | 0.13.0       | MIT OR Apache-2.0                 | Copyright (c) 2015-2018 Vlad Filippov                                                      | https://github.com/RustCrypto/KDFs/                                               |
| hmac                    | 0.12.1       | MIT OR Apache-2.0                 | Copyright (c) 2017 Artyom Pavlov                                                           | https://github.com/RustCrypto/MACs                                                |
| hmac                    | 0.13.0       | MIT OR Apache-2.0                 | Copyright (c) 2017 Artyom Pavlov                                                           | https://github.com/RustCrypto/MACs                                                |
| http                    | 1.6.0        | MIT OR Apache-2.0                 | Copyright 2017 http-rs authors                                                             | https://github.com/hyperium/http                                                  |
| hybrid-array            | 0.4.16       | MIT OR Apache-2.0                 | Copyright (c) 2022-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/hybrid-array                                        |
| icu_collections         | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| icu_locale_core         | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| icu_normalizer          | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| icu_normalizer_data     | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| icu_properties          | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| icu_properties_data     | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| icu_provider            | 2.4.0        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| idna                    | 1.1.0        | MIT OR Apache-2.0                 | Copyright (c) 2013-2025 The rust-url developers                                            | https://github.com/servo/rust-url/                                                |
| idna_adapter            | 1.2.2        | Apache-2.0 OR MIT                 | The rust-url developers                                                                    | https://github.com/hsivonen/idna_adapter                                          |
| inout                   | 0.2.6        | MIT OR Apache-2.0                 | Copyright (c) 2022-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| ironrdp-blocking        | 0.12.0       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-bulk            | 0.2.0        | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-cliprdr         | 0.9.1        | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-connector       | 0.12.0       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-core            | 0.3.1        | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-displaycontrol  | 0.11.0       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-dvc             | 0.10.1       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-egfx            | 0.5.1        | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-error           | 0.2.1        | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-graphics        | 0.11.1       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-pdu             | 0.11.1       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-rdpei           | 0.3.1        | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-session         | 0.14.0       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| ironrdp-svc             | 0.10.1       | MIT OR Apache-2.0                 | Devolutions Inc., Teleport                                                                 | https://github.com/Devolutions/IronRDP                                            |
| iso7816                 | 0.1.4        | Apache-2.0 OR MIT                 | Copyright (c) 2020 SoloKeys                                                                | https://github.com/trussed-dev/iso7816                                            |
| iso7816-tlv             | 0.4.4        | ISC                               | Copyright (C) 2019 Julien Kowalski <kowalski.julien@gmail.com>                             | https://github.com/jkowalsk/iso7816-tlv                                           |
| keccak                  | 0.2.3        | Apache-2.0 OR MIT                 | Copyright (c) 2018-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/sponges                                             |
| libloading              | 0.8.9        | ISC                               | Copyright © 2015, Simonas Kazlauskas                                                       | https://github.com/nagisa/rust_libloading/                                        |
| libz-sys                | 1.1.33       | MIT OR Apache-2.0                 | Copyright (c) 2014 Alex Crichton                                                           | https://github.com/rust-lang/libz-sys                                             |
| litemap                 | 0.8.3        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| lock_api                | 0.4.14       | MIT OR Apache-2.0                 | Copyright (c) 2016 The Rust Project Developers                                             | https://github.com/Amanieu/parking_lot                                            |
| log                     | 0.4.35       | MIT OR Apache-2.0                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/rust-lang/log                                                  |
| md-5                    | 0.10.6       | MIT OR Apache-2.0                 | Copyright (c) 2006-2009 Graydon Hoare                                                      | https://github.com/RustCrypto/hashes                                              |
| md-5                    | 0.11.0       | MIT OR Apache-2.0                 | Copyright (c) 2016-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/hashes                                              |
| md4                     | 0.11.0       | MIT OR Apache-2.0                 | Copyright (c) 2016-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/hashes                                              |
| minimal-lexical         | 0.2.1        | MIT OR Apache-2.0                 | Copyright (c) 2009 The Go Authors. All rights reserved.                                    | https://github.com/Alexhuszagh/minimal-lexical                                    |
| nom                     | 7.1.3        | MIT                               | Copyright (c) 2014-2019 Geoffroy Couprie                                                   | https://github.com/Geal/nom                                                       |
| num-bigint              | 0.4.8        | MIT OR Apache-2.0                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/rust-num/num-bigint                                            |
| num-conv                | 0.2.2        | MIT OR Apache-2.0                 | Jacob Pratt                                                                                | https://github.com/jhpratt/num-conv                                               |
| num-derive              | 0.5.1        | MIT OR Apache-2.0                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/rust-num/num-derive                                            |
| num-integer             | 0.1.47       | MIT OR Apache-2.0                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/rust-num/num-integer                                           |
| num-traits              | 0.2.19       | MIT OR Apache-2.0                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/rust-num/num-traits                                            |
| oid                     | 0.2.1        | MIT OR Apache-2.0                 | Copyright 2019 Sean Bruton.                                                                | https://github.com/UnnecessaryEngineering/oid                                     |
| openssl-probe           | 0.2.2        | MIT OR Apache-2.0                 | Copyright (c) 2014 Alex Crichton                                                           | https://github.com/rustls/openssl-probe                                           |
| p256                    | 0.14.0       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2026 RustCrypto Developers                                              | https://github.com/RustCrypto/elliptic-curves                                     |
| p384                    | 0.14.0       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2021 RustCrypto Developers                                              | https://github.com/RustCrypto/elliptic-curves                                     |
| p521                    | 0.14.1       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2026 RustCrypto Developers                                              | https://github.com/RustCrypto/elliptic-curves                                     |
| pbkdf2                  | 0.13.0       | MIT OR Apache-2.0                 | Copyright (c) 2017 Artyom Pavlov                                                           | https://github.com/RustCrypto/password-hashes                                     |
| pem-rfc7468             | 1.0.0        | Apache-2.0 OR MIT                 | Copyright (c) 2021-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| percent-encoding        | 2.3.2        | MIT OR Apache-2.0                 | Copyright (c) 2013-2025 The rust-url developers                                            | https://github.com/servo/rust-url/                                                |
| picky                   | 7.0.0-rc.26  | MIT OR Apache-2.0                 | Benoît CORTIER, Jonathan Trepanier, François Dubois, Richard Markiewicz, Ionut Mihalcea, K | https://github.com/Devolutions/picky-rs                                           |
| picky-asn1              | 0.10.2       | MIT OR Apache-2.0                 | Benoît CORTIER, Alexandr Yusuk, Brian Maher                                                | https://github.com/Devolutions/picky-rs                                           |
| picky-asn1-der          | 0.5.9        | MIT OR Apache-2.0                 | KizzyCode Software Labs./Keziah Biermann, Benoît CORTIER, Alexandr Yusuk                   | https://github.com/Devolutions/picky-rs                                           |
| picky-asn1-x509         | 0.15.6       | MIT OR Apache-2.0                 | Benoît CORTIER, Sergey Noskov, Kim Altintop, Joe Ellis, Hugues de Valon, Isode Ltd./Geober | https://github.com/Devolutions/picky-rs                                           |
| picky-krb               | 0.12.4       | MIT OR Apache-2.0                 | Devolutions Inc.                                                                           | https://github.com/Devolutions/picky-rs                                           |
| pin-project-lite        | 0.2.19       | Apache-2.0 OR MIT                 | The pin-project-lite developers                                                            | https://github.com/taiki-e/pin-project-lite                                       |
| pkcs1                   | 0.7.5        | Apache-2.0 OR MIT                 | Copyright (c) 2021-2023 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats/tree/master/pkcs1                           |
| pkcs1                   | 0.8.0-rc.4   | Apache-2.0 OR MIT                 | Copyright (c) 2021-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| pkcs8                   | 0.11.0       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| polyval                 | 0.7.3        | Apache-2.0 OR MIT                 | Copyright (c) 2019-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/universal-hashes                                    |
| potential_utf           | 0.1.6        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| powerfmt                | 0.2.1        | MIT OR Apache-2.0                 | Copyright 2023 Jacob Pratt et al.                                                          | https://github.com/jhpratt/powerfmt                                               |
| ppv-lite86              | 0.2.21       | MIT OR Apache-2.0                 | Copyright 2019 The CryptoCorrosion Contributors                                            | https://github.com/cryptocorrosion/cryptocorrosion                                |
| primefield              | 0.14.0       | Apache-2.0 OR MIT                 | Copyright (c) 2024-2026 RustCrypto Developers                                              | https://github.com/RustCrypto/elliptic-curves                                     |
| primeorder              | 0.14.0       | Apache-2.0 OR MIT                 | Copyright (c) 2020-2023 RustCrypto Developers                                              | https://github.com/RustCrypto/elliptic-curves                                     |
| radium                  | 0.7.0        | MIT                               | Copyright (c) 2019 kneecaw (Nika Layzell)                                                  | https://github.com/bitvecto-rs/radium                                             |
| rand                    | 0.10.5       | MIT OR Apache-2.0                 | Copyright 2018 Developers of the Rand project                                              | https://github.com/rust-random/rand                                               |
| rand                    | 0.9.5        | MIT OR Apache-2.0                 | Copyright 2018 Developers of the Rand project                                              | https://github.com/rust-random/rand                                               |
| rand_chacha             | 0.9.0        | MIT OR Apache-2.0                 | Copyright 2018 Developers of the Rand project                                              | https://github.com/rust-random/rand                                               |
| rand_core               | 0.10.1       | MIT OR Apache-2.0                 | Copyright (c) 2018-2026 The Rand Project Developers                                        | https://github.com/rust-random/rand_core                                          |
| rand_core               | 0.9.5        | MIT OR Apache-2.0                 | Copyright 2018 Developers of the Rand project                                              | https://github.com/rust-random/rand                                               |
| rc2                     | 0.9.0        | MIT OR Apache-2.0                 | Copyright 2017 Damian Czaja                                                                | https://github.com/RustCrypto/block-ciphers                                       |
| rfc6979                 | 0.6.0        | Apache-2.0 OR MIT                 | Copyright 2018-2022 RustCrypto Developers                                                  | https://github.com/RustCrypto/signatures                                          |
| rsa                     | 0.10.0-rc.18 | MIT OR Apache-2.0                 | RustCrypto Developers, dignifiedquire                                                      | https://github.com/RustCrypto/RSA                                                 |
| rusticata-macros        | 4.1.0        | MIT OR Apache-2.0                 | Copyright (c) 2017 Pierre Chifflier                                                        | https://github.com/rusticata/rusticata-macros.git                                 |
| rustls-native-certs     | 0.8.5        | Apache-2.0 OR ISC OR MIT          | Copyright (c) 2016, Joseph Birr-Pixton <jpixton@gmail.com>                                 | https://github.com/rustls/rustls-native-certs                                     |
| safe_arch               | 0.7.4        | Zlib OR Apache-2.0 OR MIT         | Copyright (c) 2023 Daniel "Lokathor" Gee.                                                  | https://github.com/Lokathor/safe_arch                                             |
| scopeguard              | 1.2.0        | MIT OR Apache-2.0                 | Copyright (c) 2016-2019 Ulrik Sverdrup "bluss" and scopeguard developers                   | https://github.com/bluss/scopeguard                                               |
| sec1                    | 0.8.1        | Apache-2.0 OR MIT                 | Copyright (c) 2021-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| secrecy                 | 0.10.3       | Apache-2.0 OR MIT                 | Copyright (c) 2019-2024 iqlusion                                                           | https://github.com/iqlusioninc/crates/tree/main/secrecy                           |
| serde_bytes             | 0.11.19      | MIT OR Apache-2.0                 | David Tolnay                                                                               | https://github.com/serde-rs/bytes                                                 |
| sha1                    | 0.11.0       | MIT OR Apache-2.0                 | Copyright (c) 2016-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/hashes                                              |
| sha2                    | 0.11.3       | MIT OR Apache-2.0                 | Copyright (c) 2016-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/hashes                                              |
| sha3                    | 0.12.0       | MIT OR Apache-2.0                 | Copyright (c) 2020-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/hashes                                              |
| signature               | 3.0.0        | Apache-2.0 OR MIT                 | Copyright (c) 2018-2026 RustCrypto Developers                                              | https://github.com/RustCrypto/traits                                              |
| smallvec                | 1.16.6       | MIT OR Apache-2.0                 | Copyright (c) 2018 The Servo Project Developers                                            | https://github.com/smallvec/smallvec                                              |
| spin                    | 0.9.9        | MIT                               | Copyright (c) 2014 Mathijs van de Nes                                                      | https://github.com/mvdnes/spin-rs.git                                             |
| spki                    | 0.7.3        | Apache-2.0 OR MIT                 | Copyright (c) 2021-2023 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats/tree/master/spki                            |
| spki                    | 0.8.1        | Apache-2.0 OR MIT                 | Copyright (c) 2021-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| sponge-cursor           | 0.1.0        | MIT OR Apache-2.0                 | Copyright (c) 2026 The RustCrypto Project Developers                                       | https://github.com/RustCrypto/utils                                               |
| sspi                    | 0.23.0       | MIT OR Apache-2.0                 | Devolutions Inc.                                                                           | https://github.com/devolutions/sspi-rs                                            |
| stable_deref_trait      | 1.2.1        | MIT OR Apache-2.0                 | Copyright (c) 2017 Robert Grosse                                                           | https://github.com/storyyeller/stable_deref_trait                                 |
| syn                     | 2.0.119      | MIT OR Apache-2.0                 | David Tolnay                                                                               | https://github.com/dtolnay/syn                                                    |
| synstructure            | 0.13.2       | MIT                               | Copyright 2016 Nika Layzell                                                                | https://github.com/mystor/synstructure                                            |
| synstructure            | 0.14.0       | MIT                               | Copyright 2016 Nika Layzell                                                                | https://github.com/mystor/synstructure                                            |
| tap                     | 1.0.1        | MIT                               | Copyright (c) 2017 Elliot Linder <darfink@gmail.com>                                       | https://github.com/myrrlyn/tap                                                    |
| thiserror               | 2.0.21       | MIT OR Apache-2.0                 | David Tolnay                                                                               | https://github.com/dtolnay/thiserror                                              |
| thiserror-impl          | 2.0.21       | MIT OR Apache-2.0                 | David Tolnay                                                                               | https://github.com/dtolnay/thiserror                                              |
| time                    | 0.3.55       | MIT OR Apache-2.0                 | Jacob Pratt, Time contributors                                                             | https://github.com/time-rs/time                                                   |
| time-core               | 0.1.9        | MIT OR Apache-2.0                 | Jacob Pratt, Time contributors                                                             | https://github.com/time-rs/time                                                   |
| tinystr                 | 0.8.5        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| tracing                 | 0.1.44       | MIT                               | Copyright (c) 2019 Tokio Contributors                                                      | https://github.com/tokio-rs/tracing                                               |
| tracing-attributes      | 0.1.32       | MIT                               | Copyright (c) 2019 Tokio Contributors                                                      | https://github.com/tokio-rs/tracing                                               |
| tracing-core            | 0.1.37       | MIT                               | Copyright (c) 2019 Tokio Contributors                                                      | https://github.com/tokio-rs/tracing                                               |
| typenum                 | 1.20.1       | MIT OR Apache-2.0                 | Copyright 2014 Paho Lurie-Gregg                                                            | https://github.com/paholg/typenum                                                 |
| universal-hash          | 0.6.1        | MIT OR Apache-2.0                 | Copyright (c) 2019-2025 RustCrypto Developers                                              | https://github.com/RustCrypto/traits                                              |
| url                     | 2.5.9        | MIT OR Apache-2.0                 | Copyright (c) 2013-2025 The rust-url developers                                            | https://github.com/servo/rust-url                                                 |
| utf8_iter               | 1.1.0        | Apache-2.0 OR MIT                 | Henri Sivonen                                                                              | https://github.com/hsivonen/utf8_iter                                             |
| utf_types               | 1.0.0        | Apache-2.0 OR MIT                 | Henri Sivonen                                                                              | https://github.com/hsivonen/utf_types                                             |
| uuid                    | 1.29.3       | Apache-2.0 OR MIT                 | Copyright (c) 2014 The Rust Project Developers                                             | https://github.com/uuid-rs/uuid                                                   |
| wide                    | 0.7.33       | Zlib OR Apache-2.0 OR MIT         | Copyright (c) 2020 Daniel "Lokathor" Gee.                                                  | https://github.com/Lokathor/wide                                                  |
| widestring              | 1.2.1        | MIT OR Apache-2.0                 | The widestring developers                                                                  | https://github.com/VoidStarKat/widestring-rs                                      |
| winscard                | 0.4.0        | MIT OR Apache-2.0                 | Devolutions Inc.                                                                           | https://github.com/devolutions/sspi-rs                                            |
| wnaf                    | 0.14.1       | Apache-2.0 OR MIT                 | Copyright (c) 2026 RustCrypto Developers                                                   | https://github.com/RustCrypto/elliptic-curves                                     |
| writeable               | 0.6.4        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| wyz                     | 0.5.1        | MIT                               | Copyright (c) 2018 myrrlyn (Alexander Payne)                                               | https://github.com/myrrlyn/wyz                                                    |
| x25519-dalek            | 3.0.0        | BSD-3-Clause                      | Copyright (c) 2017-2021 isis agora lovecruft. All rights reserved.                         | https://github.com/dalek-cryptography/curve25519-dalek/tree/main/x25519-dalek     |
| x509-cert               | 0.3.1        | Apache-2.0 OR MIT                 | Copyright (c) 2021-2025 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/formats                                             |
| yoke                    | 0.8.4        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| yoke-derive             | 0.8.4        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| yuv                     | 0.8.22       | BSD-3-Clause OR Apache-2.0        | Copyright 2024 Radzivon Bartoshyk                                                          | https://github.com/awxkee/yuvutils-rs                                             |
| zerocopy                | 0.8.66       | BSD-2-Clause OR Apache-2.0 OR MIT | Copyright 2023 The Fuchsia Authors                                                         | https://github.com/google/zerocopy                                                |
| zerofrom                | 0.1.8        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| zerofrom-derive         | 0.1.8        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| zeroize_derive          | 1.5.0        | Apache-2.0 OR MIT                 | Copyright (c) 2019-2026 The RustCrypto Project Developers                                  | https://github.com/RustCrypto/utils                                               |
| zerotrie                | 0.2.5        | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| zerovec                 | 0.11.9       | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |
| zerovec-derive          | 0.11.7       | Unicode-3.0                       | Copyright © 2020-2024 Unicode, Inc.                                                        | https://github.com/unicode-org/icu4x                                              |

Added in E4 (Parity, 2026-12-12): five crates for the RDP shared drive (RDPDR) and sound (RDPSND),
all used under the MIT licence (the MIT text below applies). No npm packages were added: the
browser's zlib decoder for compressed screen updates (`packages/display/src/inflate.ts`) and the
engine's PNG/DIB conversion (`engine/crates/pitika-engine/src/image.rs`) are PitikaConsole's own
code, written from RFC 1950/1951, the PNG specification and Microsoft's BITMAPINFOHEADER
documentation.

| Crate                | Version | Licence (offered) | Copyright                                         | Source                                      |
| -------------------- | ------- | ----------------- | ------------------------------------------------- | ------------------------------------------- |
| ironrdp-rdpdr        | 0.9.1   | MIT OR Apache-2.0 | Devolutions Inc., Teleport                        | https://github.com/Devolutions/IronRDP      |
| ironrdp-rdpdr-native | 0.9.1   | MIT OR Apache-2.0 | Devolutions Inc., Teleport                        | https://github.com/Devolutions/IronRDP      |
| ironrdp-rdpsnd       | 0.11.1  | MIT OR Apache-2.0 | Devolutions Inc., Teleport                        | https://github.com/Devolutions/IronRDP      |
| nix                  | 0.31.4  | MIT               | Copyright (c) 2015 Carl Lerche + nix-rust Authors | https://github.com/nix-rust/nix             |
| cfg_aliases          | 0.2.2   | MIT               | Copyright (c) 2020 Katharos Technology            | https://github.com/katharostech/cfg_aliases |

The Apache License 2.0 is at https://www.apache.org/licenses/LICENSE-2.0 (see section 1). The ISC, BSD-3-Clause, Unicode-3.0 and zlib texts follow.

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
BSD 3-Clause License (subtle; also curve25519-dalek, ed25519-dalek, x25519-dalek)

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

```text
UNICODE LICENSE V3 (ICU4X crates: Copyright © 2020-2024 Unicode, Inc.)

COPYRIGHT AND PERMISSION NOTICE

Copyright © 2020-2024 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY DOWNLOADING, INSTALLING, COPYING OR
OTHERWISE USING DATA FILES, AND/OR SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL
OF THE TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT DOWNLOAD, INSTALL, COPY,
DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a copy of data files and any
associated documentation (the "Data Files") or software and any associated documentation (the
"Software") to deal in the Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell copies of the Data Files or
Software, and to permit persons to whom the Data Files or Software are furnished to do so, provided
that either (a) this copyright and permission notice appear with all copies of the Data Files or
Software, or (b) this copyright and permission notice appear in associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT OF THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE BE LIABLE FOR ANY CLAIM, OR
ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES, OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE,
DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall not be used in advertising
or otherwise to promote the sale, use or other dealings in these Data Files or Software without
prior written authorization of the copyright holder.
```

```text
zlib License (zlib C library, built in by libz-sys)

(C) 1995-2026 Jean-loup Gailly and Mark Adler

This software is provided 'as-is', without any express or implied warranty. In no event will the
authors be held liable for any damages arising from the use of this software.

Permission is granted to anyone to use this software for any purpose, including commercial
applications, and to alter it and redistribute it freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not claim that you wrote the
   original software. If you use this software in a product, an acknowledgment in the product
   documentation would be appreciated but is not required.
2. Altered source versions must be plainly marked as such, and must not be misrepresented as being
   the original software.
3. This notice may not be removed or altered from any source distribution.
```
