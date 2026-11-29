import { createPrivateKey, X509Certificate } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { connect, createSecureContext, createServer } from "node:tls";
import type { SecureContextOptions } from "node:tls";
import type { AddressInfo } from "node:net";
import type { TlsCertificateInfo } from "@pitikaconsole/shared";
import { toPem } from "./x509.js";

/** What the server actually loads: always a PEM cert chain + unencrypted PKCS#8 key, or a PFX. */
export type TlsMaterial =
  | { kind: "pem"; certPem: string; keyPem: string }
  | { kind: "pfx"; pfx: Buffer; passphrase: string; certPem: string };

export class CertificateError extends Error {
  override readonly name = "CertificateError";
}

const PEM_BLOCK = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** Split a PEM bundle into certificates (leaf first). */
export function splitPemChain(pem: string): string[] {
  return (pem.match(PEM_BLOCK) ?? []).map((block) => `${block.trim()}\n`);
}

function parseCert(pem: string): X509Certificate {
  try {
    return new X509Certificate(pem);
  } catch {
    throw new CertificateError("The certificate is not valid PEM (X.509).");
  }
}

function contextOrThrow(options: SecureContextOptions, what: string): void {
  try {
    createSecureContext(options);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/mac verify|bad decrypt|password|pkcs12/i.test(message)) {
      throw new CertificateError(`${what}: wrong password, or the file is damaged.`);
    }
    if (/key values mismatch|private key does not match/i.test(message)) {
      throw new CertificateError("The private key does not match the certificate.");
    }
    if (/ee key too small|too small/i.test(message)) {
      throw new CertificateError("The key is too small (use RSA 2048+ or an EC key).");
    }
    throw new CertificateError(`${what} could not be loaded: ${message}`);
  }
}

/** Validate a PEM certificate (+ optional chain) and key. Returns normalized material. */
export function preparePem(input: {
  certificate: string;
  privateKey: string;
  chain?: string | undefined;
  passphrase?: string | undefined;
}): Extract<TlsMaterial, { kind: "pem" }> {
  const certs = [...splitPemChain(input.certificate), ...splitPemChain(input.chain ?? "")];
  const leafPem = certs[0];
  if (leafPem === undefined) throw new CertificateError("No certificate found in the PEM text.");
  const leaf = parseCert(leafPem);
  certs.slice(1).forEach(parseCert);
  let key: KeyObject;
  try {
    key = createPrivateKey(
      input.passphrase !== undefined && input.passphrase !== ""
        ? { key: input.privateKey, format: "pem", passphrase: input.passphrase }
        : { key: input.privateKey, format: "pem" },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    throw new CertificateError(
      /passphrase|decrypt/i.test(message)
        ? "The private key is encrypted: enter its password."
        : "The private key is not valid PEM.",
    );
  }
  if (!leaf.checkPrivateKey(key)) {
    throw new CertificateError("The private key does not match the certificate.");
  }
  const keyPem = key.export({ type: "pkcs8", format: "pem" }).toString();
  const certPem = certs.join("");
  contextOrThrow({ cert: certPem, key: keyPem }, "The certificate");
  return { kind: "pem", certPem, keyPem };
}

/**
 * Validate a .pfx/.p12 and pull its certificate chain out as PEM (for display and download).
 * Node has no PKCS#12 parser, so this loads it into a throwaway TLS server on 127.0.0.1 and reads
 * the chain back over one loopback handshake; OpenSSL itself checks the password and key match.
 */
export async function preparePfx(
  pfx: Buffer,
  passphrase: string,
  timeoutMs = 5000,
): Promise<Extract<TlsMaterial, { kind: "pfx" }>> {
  if (pfx.length === 0) throw new CertificateError("The .pfx file is empty.");
  contextOrThrow({ pfx, passphrase }, "The .pfx file");
  const server = createServer({ pfx, passphrase });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    const ders = await new Promise<Buffer[]>((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port, rejectUnauthorized: false });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new CertificateError("Reading the .pfx timed out."));
      }, timeoutMs);
      socket.once("secureConnect", () => {
        clearTimeout(timer);
        const out: Buffer[] = [];
        let cert = socket.getPeerCertificate(true);
        const seen = new Set<string>();
        while (Object.keys(cert).length > 0 && !seen.has(cert.fingerprint256)) {
          seen.add(cert.fingerprint256);
          out.push(cert.raw);
          const next = cert.issuerCertificate as typeof cert | undefined;
          if (!next) break;
          cert = next;
        }
        socket.destroy();
        resolve(out);
      });
      socket.once("error", (error) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
    if (ders.length === 0) throw new CertificateError("The .pfx has no certificate.");
    const certPem = ders.map((der) => toPem(der, "CERTIFICATE")).join("");
    return { kind: "pfx", pfx, passphrase, certPem };
  } finally {
    server.close();
  }
}

/** Options for `https.createServer` / `setSecureContext`. */
export function secureContextOptions(material: TlsMaterial): SecureContextOptions {
  return material.kind === "pem"
    ? { cert: material.certPem, key: material.keyPem }
    : { pfx: material.pfx, passphrase: material.passphrase };
}

function parseSans(text: string | undefined): string[] {
  if (text === undefined || text === "") return [];
  return text
    .split(/,\s*/)
    .map((entry) => entry.replace(/^DNS:/, "").replace(/^IP Address:/, ""))
    .filter((entry) => entry !== "");
}

const dn = (text: string): string => text.split("\n").filter(Boolean).join(", ");

/** Human-facing details of the certificate in use. */
export function describeCertificate(
  certPem: string,
  source: TlsCertificateInfo["source"],
  kind: TlsMaterial["kind"],
  now: number = Date.now(),
): TlsCertificateInfo {
  const chain = splitPemChain(certPem);
  const leaf = parseCert(chain[0] ?? "");
  const validTo = new Date(leaf.validTo);
  const keyType = leaf.publicKey.asymmetricKeyType ?? "unknown";
  const details = leaf.publicKey.asymmetricKeyDetails;
  return {
    source,
    format: kind,
    subject: dn(leaf.subject),
    issuer: dn(leaf.issuer),
    sans: parseSans(leaf.subjectAltName),
    validFrom: new Date(leaf.validFrom).toISOString(),
    validTo: validTo.toISOString(),
    daysLeft: Math.floor((validTo.getTime() - now) / 86_400_000),
    expired: validTo.getTime() <= now,
    selfSigned: leaf.subject === leaf.issuer && leaf.verify(leaf.publicKey),
    serialNumber: leaf.serialNumber,
    fingerprintSha256: leaf.fingerprint256,
    keyType:
      details?.modulusLength !== undefined
        ? `${keyType.toUpperCase()} ${String(details.modulusLength)}`
        : details?.namedCurve !== undefined
          ? `${keyType.toUpperCase()} ${details.namedCurve}`
          : keyType.toUpperCase(),
    chainLength: chain.length,
  };
}
