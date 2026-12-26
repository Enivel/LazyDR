import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { appRoot } from "../config/env.js";

/** Site passwords are encrypted at rest and only decrypted inside the browser fill action; never sent to the model or logs. */
export class Vault {
  constructor(private readonly keyPath = resolve(appRoot, "data/publication-auth.key")) {}
  private key() {
    if (!existsSync(this.keyPath)) {
      mkdirSync(dirname(this.keyPath), { recursive: true, mode: 0o700 });
      try { writeFileSync(this.keyPath, randomBytes(32), { mode: 0o600, flag: "wx" }); } catch (error) { if (!existsSync(this.keyPath)) throw error; }
    }
    const key = readFileSync(this.keyPath);
    if (key.length !== 32) throw new Error("凭据密钥无效");
    return key;
  }
  encrypt(secret: string) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const content = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), content]).toString("base64");
  }
  decrypt(encoded: string) {
    const bytes = Buffer.from(encoded, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.key(), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  }
}

/** Satisfies common password rules: upper, lower, digit, symbol; defaults to 14 chars (compatible with <=15 limits). */
export function generatePassword(maxLength = 14) {
  const targetLen = Math.max(8, Math.min(24, Math.floor(maxLength || 14)));
  const pick = (set: string, n: number) => Array.from(randomBytes(n), (b) => set[b % set.length]).join("");
  const upperCount = targetLen >= 12 ? 3 : 2;
  const digitCount = targetLen >= 12 ? 3 : 2;
  const symbolCount = targetLen >= 10 ? 2 : 1;
  const lowerCount = Math.max(3, targetLen - upperCount - digitCount - symbolCount);
  const chars = [
    ...pick("ABCDEFGHJKLMNPQRSTUVWXYZ", upperCount),
    ...pick("abcdefghijkmnpqrstuvwxyz", lowerCount),
    ...pick("23456789", digitCount),
    ...pick("!@#$%*", symbolCount),
  ].slice(0, targetLen);
  for (let i = chars.length - 1; i > 0; i--) { const j = randomBytes(1)[0] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join("");
}
