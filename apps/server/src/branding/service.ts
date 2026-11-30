import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  API_ROUTES,
  BrandingLogoTypeSchema,
  imageDimensions,
  logoProblem,
} from "@pitikaconsole/shared";
import type { Branding, BrandingLogoType, UpdateBrandingRequest } from "@pitikaconsole/shared";
import type { Db } from "../db/index.js";
import { branding } from "../db/schema.js";
import { badRequest } from "../lib/errors.js";
import { nowIso } from "../lib/ids.js";

const ROW_ID = "org";

export interface BrandingLogo {
  bytes: Buffer;
  type: BrandingLogoType;
  sha256: string;
}

/** What changed, for the audit log (never the image bytes). */
export interface BrandingChange {
  changed: string[];
  organizationName: string | null;
  logo: { type: string; bytes: number; width: number; height: number; sha256: string } | null;
}

/** Organisation name + logo (one row). Writes are superuser-only; see branding/routes.ts. */
export class BrandingService {
  constructor(
    private readonly db: Db,
    private readonly version: string,
    private readonly now: () => number = Date.now,
  ) {}

  private row() {
    return this.db.select().from(branding).where(eq(branding.id, ROW_ID)).get();
  }

  get(): Branding {
    const row = this.row();
    const hasLogo = row?.logo !== null && row?.logo !== undefined && row.logoSha256 !== null;
    const type = BrandingLogoTypeSchema.safeParse(row?.logoType);
    return {
      organizationName: row?.organizationName ?? null,
      logoUrl:
        hasLogo && type.success
          ? `${API_ROUTES.brandingLogo}?v=${(row.logoSha256 ?? "").slice(0, 16)}`
          : null,
      logoType: hasLogo && type.success ? type.data : null,
      logoWidth: hasLogo ? (row.logoWidth ?? null) : null,
      logoHeight: hasLogo ? (row.logoHeight ?? null) : null,
      updatedAt: row?.updatedAt ?? null,
      version: this.version,
    };
  }

  logo(): BrandingLogo | null {
    const row = this.row();
    if (!row?.logo || row.logoSha256 === null) return null;
    const type = BrandingLogoTypeSchema.safeParse(row.logoType);
    if (!type.success) return null;
    return { bytes: row.logo, type: type.data, sha256: row.logoSha256 };
  }

  update(patch: UpdateBrandingRequest, userId: string | null): BrandingChange {
    const current = this.row();
    const changed: string[] = [];
    let organizationName = current?.organizationName ?? null;
    if (patch.organizationName !== undefined) {
      const next =
        patch.organizationName === null || patch.organizationName === ""
          ? null
          : patch.organizationName;
      if (next !== organizationName) changed.push("organizationName");
      organizationName = next;
    }
    let logo = {
      logo: current?.logo ?? null,
      logoType: current?.logoType ?? null,
      logoSha256: current?.logoSha256 ?? null,
      logoWidth: current?.logoWidth ?? null,
      logoHeight: current?.logoHeight ?? null,
    };
    let logoInfo: BrandingChange["logo"] = null;
    if (patch.logo === null) {
      if (logo.logo !== null) changed.push("logo");
      logo = { logo: null, logoType: null, logoSha256: null, logoWidth: null, logoHeight: null };
    } else if (patch.logo !== undefined) {
      const bytes = Buffer.from(patch.logo.dataBase64.trim(), "base64");
      const problem = logoProblem(bytes, patch.logo.contentType);
      if (problem !== null) throw badRequest(problem, "invalid_logo");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const size = dimensions(bytes, patch.logo.contentType);
      if (sha256 !== logo.logoSha256) changed.push("logo");
      logo = {
        logo: bytes,
        logoType: patch.logo.contentType,
        logoSha256: sha256,
        logoWidth: size.width,
        logoHeight: size.height,
      };
      logoInfo = {
        type: patch.logo.contentType,
        bytes: bytes.length,
        width: size.width,
        height: size.height,
        sha256,
      };
    }
    const updatedAt = nowIso(this.now());
    const values = { organizationName, ...logo, updatedAt, updatedBy: userId };
    this.db
      .insert(branding)
      .values({ id: ROW_ID, ...values })
      .onConflictDoUpdate({ target: branding.id, set: values })
      .run();
    return { changed, organizationName, logo: logoInfo };
  }

  /** Back to the default PitikaConsole logo and name. Returns whether anything was set. */
  reset(): boolean {
    const had = this.row();
    this.db.delete(branding).where(eq(branding.id, ROW_ID)).run();
    return had !== undefined && (had.logo !== null || had.organizationName !== null);
  }
}

function dimensions(bytes: Buffer, type: BrandingLogoType): { width: number; height: number } {
  const size = imageDimensions(bytes, type);
  if (size === null) throw badRequest("The image header is damaged", "invalid_logo");
  return size;
}
