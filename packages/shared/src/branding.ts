import { z } from "zod";

// Organisation branding (set by the superuser) and the fixed product copyright notice.
//
// The copyright notice, the "Powered by PitikaConsole" line and the default PitikaConsole mark are
// product facts, not settings: nothing here is configurable at runtime and the footer that shows
// them cannot be hidden. Only the organisation's own logo and name are settings.

export const PRODUCT_NAME = "PitikaConsole";

/** Copyright holder of PitikaConsole's own code, exactly as the owner asked for it. */
export const COPYRIGHT_HOLDER = "Bhaskar J Mudoi";
export const COPYRIGHT_YEARS = "2026–2027";
export const COPYRIGHT_NOTICE = `© ${COPYRIGHT_YEARS} ${COPYRIGHT_HOLDER}`;
export const POWERED_BY = `Powered by ${PRODUCT_NAME}`;

/**
 * Contact shown in Help → About: an e-mail address or an https:// URL. Empty = the contact line is
 * not shown. Keep it in step with THIRD_PARTY_NOTICES.md (the GPL source offer uses it).
 */
export const PRODUCT_CONTACT: string = "bhaskarmudoi.bjm@gmail.com";

/** Owner's web page shown in Help → About (an https:// URL). Empty = the line is not shown. */
export const PRODUCT_WEBSITE: string = "https://github.com/thebjm";

/** A licence: its SPDX identifier, full name and canonical text URL. */
export interface ProductLicence {
  spdx: string;
  name: string;
  url: string;
}

/**
 * Licence of PitikaConsole's own code (full text in the repository's LICENSE file, attribution in
 * NOTICE). Keep LICENSE, NOTICE, package.json "license" and the Docker image label in step.
 */
export const PRODUCT_LICENCE: ProductLicence = {
  spdx: "Apache-2.0",
  name: "Apache License 2.0",
  url: "https://www.apache.org/licenses/LICENSE-2.0",
};

/** The short licence line shown after the copyright, e.g. "Licensed under Apache-2.0". */
export const LICENCE_LINE = `Licensed under ${PRODUCT_LICENCE.spdx}`;

/** The footer's notice: copyright plus the licence line. */
export const FOOTER_NOTICE = `${COPYRIGHT_NOTICE} · ${LICENCE_LINE}`;

/** The contact as a link target, or null when it is empty or not an e-mail / https URL. */
export function contactHref(contact: string = PRODUCT_CONTACT): string | null {
  const value = contact.trim();
  if (value === "") return null;
  if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)) return `mailto:${value}`;
  if (/^https:\/\/[^\s<>]+$/i.test(value)) return value;
  return null;
}

// ───────────────────────────── Organisation logo ─────────────────────────────

/** Largest logo accepted, in bytes (the decoded file, not its base64). */
export const BRANDING_LOGO_MAX_BYTES = 1024 * 1024;
/** Largest logo width / height in pixels (keeps decompression bombs out of every browser). */
export const BRANDING_LOGO_MAX_PIXELS = 4096;
export const ORGANIZATION_NAME_MAX = 80;

/**
 * Raster formats only. SVG is refused on purpose: it can carry scripts and external references,
 * and the logo is served to everyone, signed in or not.
 */
export const BrandingLogoTypeSchema = z.enum(["image/png", "image/jpeg", "image/webp"]);
export type BrandingLogoType = z.infer<typeof BrandingLogoTypeSchema>;

export const OrganizationNameSchema = z
  .string()
  .trim()
  .max(ORGANIZATION_NAME_MAX, { error: `At most ${String(ORGANIZATION_NAME_MAX)} characters` })
  .regex(/^[^\p{Cc}\p{Cf}]*$/u, { error: "No control characters" });

export const BrandingSchema = z.object({
  /** null = not set (the product name is shown). */
  organizationName: z.string().nullable(),
  /** Same-origin URL with a content hash (`?v=`), so a new logo shows without a hard reload. */
  logoUrl: z.string().nullable(),
  logoType: BrandingLogoTypeSchema.nullable(),
  logoWidth: z.number().int().nullable(),
  logoHeight: z.number().int().nullable(),
  updatedAt: z.string().nullable(),
  /** Server version, for the footer and Help → About (this endpoint is public). */
  version: z.string(),
});
export type Branding = z.infer<typeof BrandingSchema>;

// ceil(1 MiB / 3) * 4 base64 characters, plus slack for padding / a trailing newline.
const LOGO_BASE64_MAX = Math.ceil(BRANDING_LOGO_MAX_BYTES / 3) * 4 + 4;

export const UpdateBrandingRequestSchema = z
  .object({
    /** "" or null clears the name. */
    organizationName: OrganizationNameSchema.nullable().optional(),
    /** null removes the logo (back to the default PitikaConsole mark). */
    logo: z
      .object({
        contentType: BrandingLogoTypeSchema,
        dataBase64: z
          .string()
          .max(LOGO_BASE64_MAX, { error: "The logo is larger than 1 MB" })
          .regex(/^[A-Za-z0-9+/]+={0,2}\s*$/, { error: "Not base64" }),
      })
      .nullable()
      .optional(),
  })
  .refine((body) => body.organizationName !== undefined || body.logo !== undefined, {
    error: "Nothing to change",
  });
export type UpdateBrandingRequest = z.infer<typeof UpdateBrandingRequestSchema>;

export const DEFAULT_BRANDING: Branding = {
  organizationName: null,
  logoUrl: null,
  logoType: null,
  logoWidth: null,
  logoHeight: null,
  updatedAt: null,
  version: "",
};

/** The file type from its first bytes (PNG, JPEG, WebP), or null for anything else (SVG too). */
export function detectImageType(bytes: Uint8Array): BrandingLogoType | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") {
    return "image/webp";
  }
  return null;
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let text = "";
  for (let i = offset; i < offset + length && i < bytes.length; i++) {
    text += String.fromCharCode(bytes[i] ?? 0);
  }
  return text;
}

const u16be = (b: Uint8Array, o: number) => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u16le = (b: Uint8Array, o: number) => (b[o] ?? 0) | ((b[o + 1] ?? 0) << 8);
const u24le = (b: Uint8Array, o: number) => u16le(b, o) | ((b[o + 2] ?? 0) << 16);
const u32be = (b: Uint8Array, o: number) => u16be(b, o) * 0x10000 + u16be(b, o + 2);

/**
 * Pixel size read from the file header (PNG IHDR, JPEG SOFn, WebP VP8 / VP8L / VP8X), or null
 * when the header is missing or damaged.
 */
export function imageDimensions(
  bytes: Uint8Array,
  type: BrandingLogoType,
): { width: number; height: number } | null {
  if (type === "image/png") {
    if (bytes.length < 24 || ascii(bytes, 12, 4) !== "IHDR") return null;
    return valid(u32be(bytes, 16), u32be(bytes, 20));
  }
  if (type === "image/jpeg") {
    let offset = 2;
    while (offset + 9 < bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1] ?? 0;
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) return null;
      const length = u16be(bytes, offset + 2);
      if (length < 2) return null;
      const isFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isFrame) return valid(u16be(bytes, offset + 7), u16be(bytes, offset + 5));
      offset += 2 + length;
    }
    return null;
  }
  // WebP
  const chunk = ascii(bytes, 12, 4);
  if (chunk === "VP8 " && bytes.length >= 30) {
    return valid(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
  }
  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const b1 = bytes[21] ?? 0;
    const b2 = bytes[22] ?? 0;
    const b3 = bytes[23] ?? 0;
    const b4 = bytes[24] ?? 0;
    return valid(1 + (((b2 & 0x3f) << 8) | b1), 1 + (((b4 & 0x0f) << 10) | (b3 << 2) | (b2 >> 6)));
  }
  if (chunk === "VP8X" && bytes.length >= 30) {
    return valid(1 + u24le(bytes, 24), 1 + u24le(bytes, 27));
  }
  return null;
}

function valid(width: number, height: number): { width: number; height: number } | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * Why a logo file is refused, or null when it is fine. Used by the server (authoritative) and by
 * Settings before uploading.
 */
export function logoProblem(bytes: Uint8Array, declared?: string): string | null {
  if (bytes.length === 0) return "The file is empty";
  if (bytes.length > BRANDING_LOGO_MAX_BYTES) return "The logo is larger than 1 MB";
  const type = detectImageType(bytes);
  if (type === null) return "Use a PNG, JPEG or WebP image (SVG is not accepted)";
  if (declared !== undefined && declared !== type) {
    return "The file content does not match its type";
  }
  const size = imageDimensions(bytes, type);
  if (size === null) return "The image header is damaged";
  if (size.width > BRANDING_LOGO_MAX_PIXELS || size.height > BRANDING_LOGO_MAX_PIXELS) {
    return `The image is larger than ${String(BRANDING_LOGO_MAX_PIXELS)} × ${String(BRANDING_LOGO_MAX_PIXELS)} pixels`;
  }
  return null;
}
