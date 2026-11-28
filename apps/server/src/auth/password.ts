import { hash, verify } from "@node-rs/argon2";

/** Argon2id parameters for login passwords (OWASP: m=19 MiB, t=2, p=1 minimum; we use more). */
export interface PasswordHashParams {
  memoryKib: number;
  iterations: number;
  parallelism: number;
}

export const DEFAULT_PASSWORD_HASH_PARAMS: PasswordHashParams = {
  memoryKib: 46 * 1024,
  iterations: 2,
  parallelism: 1,
};

// @node-rs/argon2 uses Argon2id (v0x13) by default; its Algorithm export is a const enum that
// isolated-module builds cannot reference, so the default is relied on (and tested).
export class PasswordHasher {
  /** Hash of a random string, verified against for unknown usernames so timing does not leak. */
  private dummyHash: Promise<string> | undefined;

  constructor(private readonly params: PasswordHashParams = DEFAULT_PASSWORD_HASH_PARAMS) {}

  hash(password: string): Promise<string> {
    return hash(password, {
      memoryCost: this.params.memoryKib,
      timeCost: this.params.iterations,
      parallelism: this.params.parallelism,
    });
  }

  async verify(encoded: string, password: string): Promise<boolean> {
    try {
      return await verify(encoded, password);
    } catch {
      return false;
    }
  }

  /** Spend the same effort as a real verification, then fail. */
  async verifyDummy(password: string): Promise<false> {
    this.dummyHash ??= this.hash(`dummy-${String(Math.random())}`);
    await this.verify(await this.dummyHash, password);
    return false;
  }
}
