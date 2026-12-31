import { describe, expect, it } from "vitest";
import {
  BRANDING_LOGO_MAX_BYTES,
  COPYRIGHT_NOTICE,
  FOOTER_NOTICE,
  LICENCE_LINE,
  PRODUCT_LICENCE,
  UpdateBrandingRequestSchema,
  contactHref,
  detectImageType,
  imageDimensions,
  logoProblem,
} from "./branding.js";

/** Minimal PNG: signature + IHDR with the given size (enough for the header checks). */
function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.set([0, 0, 0, 13], 8);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  return bytes;
}

function jpegHeader(width: number, height: number): Uint8Array {
  // SOI, an APP0 segment, then SOF0 with height / width.
  return new Uint8Array([
    0xff,
    0xd8,
    0xff,
    0xe0,
    0x00,
    0x04,
    0x00,
    0x00,
    0xff,
    0xc0,
    0x00,
    0x11,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
    0,
  ]);
}

function webpVp8x(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set(new TextEncoder().encode("RIFF"), 0);
  bytes.set(new TextEncoder().encode("WEBP"), 8);
  bytes.set(new TextEncoder().encode("VP8X"), 12);
  const w = width - 1;
  const h = height - 1;
  bytes.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff], 24);
  bytes.set([h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 27);
  return bytes;
}

describe("copyright notice", () => {
  it("names the owner exactly", () => {
    expect(COPYRIGHT_NOTICE).toBe("© 2026–2027 Bhaskar J Mudoi");
  });

  it("is licensed under Apache-2.0", () => {
    expect(PRODUCT_LICENCE).toEqual({
      spdx: "Apache-2.0",
      name: "Apache License 2.0",
      url: "https://www.apache.org/licenses/LICENSE-2.0",
    });
    expect(LICENCE_LINE).toBe("Licensed under Apache-2.0");
    expect(FOOTER_NOTICE).toBe("© 2026–2027 Bhaskar J Mudoi · Licensed under Apache-2.0");
  });
});

describe("contactHref", () => {
  it("links e-mail and https only", () => {
    expect(contactHref("")).toBeNull();
    expect(contactHref("owner@example.com")).toBe("mailto:owner@example.com");
    expect(contactHref("https://example.com/pitika")).toBe("https://example.com/pitika");
    expect(contactHref("javascript:alert(1)")).toBeNull();
    expect(contactHref("http://example.com")).toBeNull();
  });
});

describe("logo checks", () => {
  it("detects PNG, JPEG and WebP by their first bytes and reads the size", () => {
    expect(detectImageType(pngHeader(64, 32))).toBe("image/png");
    expect(imageDimensions(pngHeader(64, 32), "image/png")).toEqual({ width: 64, height: 32 });
    expect(detectImageType(jpegHeader(300, 200))).toBe("image/jpeg");
    expect(imageDimensions(jpegHeader(300, 200), "image/jpeg")).toEqual({
      width: 300,
      height: 200,
    });
    expect(detectImageType(webpVp8x(512, 128))).toBe("image/webp");
    expect(imageDimensions(webpVp8x(512, 128), "image/webp")).toEqual({ width: 512, height: 128 });
  });

  it("refuses SVG, other files, mismatched types, huge images and big files", () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(detectImageType(svg)).toBeNull();
    expect(logoProblem(svg)).toMatch(/SVG is not accepted/);
    expect(logoProblem(new Uint8Array())).toMatch(/empty/);
    expect(logoProblem(pngHeader(10, 10), "image/jpeg")).toMatch(/does not match/);
    expect(logoProblem(pngHeader(5000, 10))).toMatch(/4096/);
    const big = new Uint8Array(BRANDING_LOGO_MAX_BYTES + 1);
    big.set(pngHeader(10, 10));
    expect(logoProblem(big)).toMatch(/1 MB/);
    expect(logoProblem(pngHeader(256, 256), "image/png")).toBeNull();
  });

  it("validates the update request", () => {
    expect(UpdateBrandingRequestSchema.safeParse({}).success).toBe(false);
    expect(UpdateBrandingRequestSchema.safeParse({ organizationName: "Acme Ltd" }).success).toBe(
      true,
    );
    expect(UpdateBrandingRequestSchema.safeParse({ organizationName: "a\u0000b" }).success).toBe(
      false,
    );
    expect(
      UpdateBrandingRequestSchema.safeParse({
        logo: { contentType: "image/svg+xml", dataBase64: "AAAA" },
      }).success,
    ).toBe(false);
    expect(UpdateBrandingRequestSchema.safeParse({ logo: null }).success).toBe(true);
  });
});
