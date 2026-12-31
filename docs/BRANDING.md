# Organisation branding and the copyright notice

© 2026–2027 Bhaskar J Mudoi · Licensed under the Apache License 2.0 (see `LICENSE` and `NOTICE`).

PitikaConsole can carry the logo and name of the organisation that runs it, while the product's
own copyright notice stays fixed on every screen.

## What the superuser can change

**Settings → Organisation branding** (only the superuser, i.e. the organisation head, can change
it; other admins see it read-only; the server refuses anyone else with `403 superuser_required`
and logs `access.denied`):

| Setting           | Where it shows                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Organisation logo | Header (instead of the PitikaConsole mark), setup / sign-in / 2FA screens, Welcome tab, browser tab icon                  |
| Organisation name | Header text, under the logo on the sign-in screens, Welcome tab, browser tab title (`Acme – PitikaConsole`), Help → About |
| Reset to default  | Removes both and goes back to the PitikaConsole logo and name                                                             |

- **Logo files:** PNG, JPEG or WebP, at most **1 MB** and **4096 × 4096 px**. The type is checked
  from the file's first bytes, not its name, and the pixel size is read from the header (so a
  small file cannot hide a huge image). **SVG is refused**: an SVG can carry scripts and outside
  references, and the logo is served to everyone, signed in or not. Convert SVG logos to PNG
  first (a wide logo with a transparent background works best; the header shows it up to 32 px
  high).
- **Name:** up to 80 characters, no control characters; empty = PitikaConsole.
- If no superuser has been designated yet, nobody can change the branding: designate one first
  (Settings → Superuser).
- Changes show at once for the superuser; other open browsers pick them up within a minute or
  when the tab regains focus. The logo URL contains a hash of the file (`?v=…`), so a new logo is
  never hidden by the browser cache and no hard reload is needed.
- Every change and reset is in the audit log (`settings.branding.update`,
  `settings.branding.reset`) with the name, file type, size, pixel size and SHA-256 of the logo
  (never the image itself).

## What nobody can change

A slim footer at the bottom of every screen, including setup and sign-in:

> [PitikaConsole mark] Powered by PitikaConsole v<version> · © 2026–2027 Bhaskar J Mudoi · Licensed under Apache-2.0 · About

- It always uses the **default PitikaConsole mark**, never the organisation logo.
- There is no setting, role or environment variable that hides or edits it; the text is a
  constant in `packages/shared/src/branding.ts`.
- **Focus mode** (session fills the window): the footer stays as the slim bar below the session,
  so it never covers the remote screen. **Browser full screen** (Ctrl+Alt+Enter → Full screen)
  shows only the session by definition, so the footer is out of view until full screen ends; it
  is not drawn on top of the remote screen.
- On a phone the line may wrap to two short lines.

## Help → About

Opens from the footer's **About**, the user menu (**Help & About**) and the command palette
(Ctrl+K → "Help & About"), also before sign-in. It shows the default PitikaConsole logo, the
version, the organisation name (if set), the copyright, the licence and the third-party notices
(the full `THIRD_PARTY_NOTICES.md`, loaded only when you open it).

- **Licence:** Apache License 2.0 (Apache-2.0), linked to its canonical text; **Licence and NOTICE**
  shows the repository's `NOTICE` and `LICENSE` files. Set by `PRODUCT_LICENCE` in
  `packages/shared/src/branding.ts`; the footer's "Licensed under Apache-2.0" comes from the same
  constant. Keep it in step with `LICENSE`, `NOTICE`, the `license` field of the `package.json`
  files, the Docker image label and the Licence section of `README.md`.
- **Contact:** bhaskarmudoi.bjm@gmail.com, shown as a `mailto:` link (`PRODUCT_CONTACT` in
  `packages/shared/src/branding.ts`). The same address is in the GPL written source offer in
  `THIRD_PARTY_NOTICES.md`; change both together.
- **Website:** https://github.com/thebjm, opens in a new tab (`PRODUCT_WEBSITE` in the same file;
  empty hides the line).

## API

| Method & path        | Who       | Purpose                                                                                                                |
| -------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `GET /branding`      | anyone    | `{organizationName, logoUrl, logoType, logoWidth, logoHeight, updatedAt, version}`                                     |
| `GET /branding/logo` | anyone    | The logo file; `?v=<hash>` → cached for a year, otherwise revalidated (ETag); `nosniff`, `default-src 'none'; sandbox` |
| `PUT /branding`      | superuser | `{organizationName?: string \| null, logo?: {contentType, dataBase64} \| null}`                                        |
| `DELETE /branding`   | superuser | Reset to the defaults                                                                                                  |

Stored in the `branding` table (migration `0008_org_branding`, applied automatically at start).
Backups made with `deploy/scripts/backup.sh` include it (it is in the database).
