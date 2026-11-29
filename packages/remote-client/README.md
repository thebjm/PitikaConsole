# @pitikaconsole/remote-client

Browser-side client used by PitikaConsole's RDP / VNC / Telnet tabs to talk to the
PitikaConsole Remote Engine (display drawing, keyboard, mouse, clipboard and file streams).

**This folder is third-party code, not PitikaConsole's own work.**

- `index.js` is the ES module build of the Apache Guacamole JavaScript client
  (guacamole-common-js) **version 1.6.0**, copied byte-for-byte from the npm package
  `guacamole-common-js@1.6.0` (`dist/esm/guacamole-common.js`, SHA-256
  `f20bc31886ba5ab65f42dae6915728f4a24825773fd61823c0c6db194b157edd`). It was verified
  equivalent to the official Apache release source when it was first added. Only the file name
  changed; the content, including every licence header, is unmodified.
- Licence: Apache License 2.0 (`LICENSE`), with the attribution in `NOTICE`. Both files must
  stay with this code in any copy you distribute, including Docker images.
- Upstream source: https://guacamole.apache.org/ and
  https://github.com/apache/guacamole-client/tree/1.6.0/guacamole-common-js
- `index.d.ts` (typings for the parts PitikaConsole uses) is PitikaConsole's own file.

To update: replace `index.js` with the new upstream release, update the version and checksum
above, and re-run the remote tab tests.
