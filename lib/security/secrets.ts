import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { getLogger } from "@/lib/logging/logger";

let warnedDevKey = false;
const DEV_ENCRYPTION_KEY = "recursive-factory-dev-encryption-key";
const logger = getLogger("security.secrets");

function getRawEncryptionKey(): string {
  const key = process.env.APP_ENCRYPTION_KEY?.trim();
  if (key) {
    return key;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("APP_ENCRYPTION_KEY is required in production.");
  }

  if (!warnedDevKey) {
    warnedDevKey = true;
    logger.warn("APP_ENCRYPTION_KEY not set. Falling back to a development key.");
  }
  return DEV_ENCRYPTION_KEY;
}

function deriveKeyBytes(): Buffer {
  return createHash("sha256").update(getRawEncryptionKey()).digest();
}

export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  authTag: string;
  version: number;
}

export function encryptSecret(plaintext: string): EncryptedSecret {
  const iv = randomBytes(12);
  const key = deriveKeyBytes();
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    version: 1
  };
}

/** Recognises a value later without storing it. `purpose` keeps the fingerprints of different uses apart. */
export function keyedFingerprint(purpose: string, value: string): string {
  return createHmac("sha256", deriveKeyBytes()).update(`${purpose}\0${value}`).digest("base64");
}

export function decryptSecret(encrypted: EncryptedSecret): string {
  const key = deriveKeyBytes();
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "base64"));
  decipher.setAuthTag(Buffer.from(encrypted.authTag, "base64"));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
    decipher.final()
  ]);
  return plaintext.toString("utf8");
}
