import { eq } from "drizzle-orm";
import type {
  TlsCertificateInfo,
  TlsStatus,
  UploadCertificateRequest,
} from "@pitikaconsole/shared";
import type { AuthKey } from "../auth/auth-key.js";
import type { Db } from "../db/index.js";
import { appSettings } from "../db/schema.js";
import { badRequest } from "../lib/errors.js";
import { nowIso } from "../lib/ids.js";
import {
  CertificateError,
  describeCertificate,
  preparePem,
  preparePfx,
  secureContextOptions,
} from "./certificate.js";
import type { TlsMaterial } from "./certificate.js";
import { generateSelfSigned } from "./x509.js";
import type { SecureContextOptions } from "node:tls";

const KEY = "tls";
/** Renew the self-signed certificate this many days before it expires. */
const RENEW_DAYS = 30;

// A type alias (not an interface) so it fits the JSON column's Record<string, unknown>.
type StoredTls = {
  source: TlsCertificateInfo["source"];
  /** auth.key-sealed JSON of the material (base64). */
  sealed: string;
};

interface SealedMaterial {
  kind: "pem" | "pfx";
  certPem: string;
  keyPem?: string;
  pfxBase64?: string;
  passphrase?: string;
}

export interface TlsManagerOptions {
  db: Db;
  authKey: AuthKey;
  /** Names besides localhost/127.0.0.1 for the self-signed certificate. */
  extraSans: string[];
  enabled: boolean;
  httpRedirectPort: number | null;
  now?: () => number;
}

/**
 * The HTTPS certificate: an uploaded one, or a self-signed one generated on first start. It is
 * stored in the database (app_settings "tls"), sealed with auth.key like TOTP secrets, so it works
 * before anyone unlocks the vault and is covered by the usual db + auth.key backup.
 */
export class TlsManager {
  private material: TlsMaterial | null = null;
  private source: TlsCertificateInfo["source"] = "self-signed";
  private apply: ((options: SecureContextOptions) => void) | null = null;
  private readonly now: () => number;

  constructor(private readonly options: TlsManagerOptions) {
    this.now = options.now ?? Date.now;
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** Every name the self-signed certificate covers. */
  selfSignedNames(): string[] {
    const names = ["localhost", "127.0.0.1", "::1", ...this.options.extraSans];
    return [...new Set(names.map((n) => n.toLowerCase()))];
  }

  /**
   * Load the stored certificate, generating (or renewing) the self-signed one when needed.
   * Returns the options for `https.createServer`.
   */
  init(): SecureContextOptions {
    const stored = this.load();
    if (stored !== null) {
      this.material = stored.material;
      this.source = stored.source;
      if (stored.source === "self-signed" && this.selfSignedOutdated(stored.material)) {
        this.generate();
      }
    } else {
      this.generate();
    }
    return this.contextOptions();
  }

  /** Called once the HTTPS server exists, so later changes reach it without a restart. */
  attach(apply: (options: SecureContextOptions) => void): void {
    this.apply = apply;
  }

  contextOptions(): SecureContextOptions {
    if (this.material === null) throw new Error("TLS manager not initialized");
    return secureContextOptions(this.material);
  }

  info(): TlsCertificateInfo | null {
    if (this.material === null) {
      const stored = this.load();
      if (stored === null) return null;
      return describeCertificate(
        stored.material.certPem,
        stored.source,
        stored.material.kind,
        this.now(),
      );
    }
    return describeCertificate(this.material.certPem, this.source, this.material.kind, this.now());
  }

  status(): TlsStatus {
    return {
      enabled: this.options.enabled,
      certificate: this.info(),
      configuredSans: this.options.extraSans,
      httpRedirectPort: this.options.httpRedirectPort,
    };
  }

  /** PEM of the certificate (and chain) in use, for download. */
  certificatePem(): string | null {
    if (this.material !== null) return this.material.certPem;
    return this.load()?.material.certPem ?? null;
  }

  /** Validate and switch to an uploaded certificate. Live connections keep their old one. */
  async upload(request: UploadCertificateRequest): Promise<TlsCertificateInfo> {
    let material: TlsMaterial;
    try {
      if (request.kind === "pem") {
        material = preparePem(request);
      } else {
        const pfx = Buffer.from(request.pfxBase64.replace(/\s+/g, ""), "base64");
        material = await preparePfx(pfx, request.passphrase);
      }
    } catch (error) {
      if (error instanceof CertificateError) throw badRequest(error.message, "invalid_certificate");
      throw error;
    }
    const info = describeCertificate(material.certPem, "uploaded", material.kind, this.now());
    if (info.expired) {
      throw badRequest("This certificate has already expired.", "certificate_expired");
    }
    this.save(material, "uploaded");
    this.use(material, "uploaded");
    return info;
  }

  /** Replace whatever is in use with a new self-signed certificate. */
  regenerate(): TlsCertificateInfo {
    this.generate();
    const info = this.info();
    if (info === null) throw new Error("self-signed generation failed");
    return info;
  }

  private generate(): void {
    const { certPem, keyPem } = generateSelfSigned({
      names: this.selfSignedNames(),
      now: new Date(this.now()),
      commonName: this.options.extraSans[0] ?? "localhost",
    });
    const material: TlsMaterial = { kind: "pem", certPem, keyPem };
    this.save(material, "self-signed");
    this.use(material, "self-signed");
  }

  private use(material: TlsMaterial, source: TlsCertificateInfo["source"]): void {
    this.material = material;
    this.source = source;
    this.apply?.(secureContextOptions(material));
  }

  private selfSignedOutdated(material: TlsMaterial): boolean {
    const info = describeCertificate(material.certPem, "self-signed", material.kind, this.now());
    if (info.daysLeft < RENEW_DAYS) return true;
    // A name added to PITIKA_TLS_SAN needs a new certificate.
    const have = new Set(info.sans.map((n) => n.toLowerCase().replace(/^0:0:0:0:0:0:0:1$/, "::1")));
    return this.selfSignedNames().some((name) => !have.has(name));
  }

  private load(): { material: TlsMaterial; source: TlsCertificateInfo["source"] } | null {
    const row = this.options.db.select().from(appSettings).where(eq(appSettings.key, KEY)).get();
    const value = row?.value as StoredTls | undefined;
    if (value === undefined || typeof value.sealed !== "string") return null;
    const json = this.options.authKey.open("tls:certificate", Buffer.from(value.sealed, "base64"));
    const sealed = JSON.parse(json) as SealedMaterial;
    const material: TlsMaterial =
      sealed.kind === "pfx"
        ? {
            kind: "pfx",
            pfx: Buffer.from(sealed.pfxBase64 ?? "", "base64"),
            passphrase: sealed.passphrase ?? "",
            certPem: sealed.certPem,
          }
        : { kind: "pem", certPem: sealed.certPem, keyPem: sealed.keyPem ?? "" };
    return { material, source: value.source === "uploaded" ? "uploaded" : "self-signed" };
  }

  private save(material: TlsMaterial, source: TlsCertificateInfo["source"]): void {
    const sealed: SealedMaterial =
      material.kind === "pfx"
        ? {
            kind: "pfx",
            certPem: material.certPem,
            pfxBase64: material.pfx.toString("base64"),
            passphrase: material.passphrase,
          }
        : { kind: "pem", certPem: material.certPem, keyPem: material.keyPem };
    const value: StoredTls = {
      source,
      sealed: this.options.authKey
        .seal("tls:certificate", JSON.stringify(sealed))
        .toString("base64"),
    };
    const updatedAt = nowIso(this.now());
    this.options.db
      .insert(appSettings)
      .values({ key: KEY, value, updatedAt, updatedBy: null })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updatedAt } })
      .run();
  }
}
