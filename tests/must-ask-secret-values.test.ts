/**
 * Which private keys the must-ask check finds (`secretsIn`, lib/must-ask/secret-values.ts). A real key's random part is
 * at least 64 characters (Ed25519), so the 14 characters every RSA key starts with are no key; every real one, however it
 * is written in code, still is. The keys are made here, so none is stored in the repository.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { secretsIn } from "@/lib/must-ask/secret-values";

const pem = (type: "ed25519" | "rsa" | "ec", format: "pkcs8" | "sec1" = "pkcs8") =>
  (type === "rsa"
    ? generateKeyPairSync("rsa", { modulusLength: 1024 })
    : type === "ec"
      ? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      : generateKeyPairSync("ed25519")
  ).privateKey.export({ type: format, format: "pem" }) as string;

/** The older encrypted form, with its `Proc-Type` and `DEK-Info` lines. */
const encrypted = (type: "rsa" | "ec") =>
  (type === "rsa" ? generateKeyPairSync("rsa", { modulusLength: 1024 }) : generateKeyPairSync("ec", { namedCurve: "prime256v1" })).privateKey.export({ type: type === "rsa" ? "pkcs1" : "sec1", format: "pem", cipher: "aes-256-cbc", passphrase: "made up here" }) as string;
const joined = (text: string) =>
  text
    .split("\n")
    .map((line) => JSON.stringify(`${line}\n`))
    .join(" +\n  ");

const keys = (text: string) => secretsIn(text).filter(({ kind }) => kind === "private key");

describe("private keys", () => {
  it("the first characters that every such key starts with are no key", () => {
    expect(keys('const sample = "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBg\\n-----END PRIVATE KEY-----";')).toEqual([]);
    expect(keys("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n")).toEqual([]);
    expect(keys("-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0A1B2C3D\n\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n")).toEqual([]);
  });

  it.each<[string, () => string]>([
    ["an Ed25519 key, the shortest there is", () => pem("ed25519")],
    ["an EC key", () => pem("ec", "sec1")],
    ["an RSA key", () => pem("rsa")],
    ["an Ed25519 key written in one string with \\n", () => JSON.stringify(pem("ed25519"))],
    [
      "an Ed25519 key put together from strings",
      () =>
        pem("ed25519")
          .split("\n")
          .map((line) => JSON.stringify(`${line}\n`))
          .join(" +\n  ")
    ],
    ["an Ed25519 key whose random part is cut after 44 characters", () => pem("ed25519").replace(/\n([A-Za-z0-9+/=]{44})[A-Za-z0-9+/=]*\n/, "\n$1\n")],
    // Encrypted keys: the newer form, and the older one with its two header lines before the random part.
    ["an encrypted Ed25519 key", () => generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "made up here" }) as string],
    ["an encrypted RSA key in the older form", () => generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: "made up here" }) as string],
    ["an encrypted RSA key in the older form, in one string", () => JSON.stringify(generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: "made up here" }))],
    // A random text this long holds such words by chance; it is still a key.
    ["an RSA key whose random part happens to hold a word like test", () => pem("rsa").replace(/\n([A-Za-z0-9+/]{20})[A-Za-z0-9+/]{10}/, "\n$1TestSecrt")],
    ["an encrypted RSA key in the older form, put together from strings", () => joined(encrypted("rsa"))],
    ["an encrypted EC key in the older form, put together from strings", () => joined(encrypted("ec"))],
    ["an encrypted RSA key in the older form, as lines joined in code", () => `${JSON.stringify(encrypted("rsa").split("\n"))}.join("\\n")`],
    ["an encrypted EC key in the older form, as lines joined in code", () => `${JSON.stringify(encrypted("ec").split("\n"))}.join("\\n")`],
    ["an Ed25519 key whose random part stands on a line that starts like a header", () => pem("ed25519").replace("-----\n", "-----\nDEK-Info: ")],
    ["an Ed25519 key in OpenSSH's form", () => `-----BEGIN OPENSSH PRIVATE KEY-----\n${randomBytes(300).toString("base64").replace(/(.{70})/g, "$1\n")}\n-----END OPENSSH PRIVATE KEY-----\n`]
  ])("%s is found", (_name, make) => {
    expect(keys(make())).toHaveLength(1);
  });
});

describe("how a raised limit is worded", () => {
  it("a limit in turns is no amount of dollars", async () => {
    const { mustAskEffects } = await import("@/lib/must-ask/effects");
    const template = (turns: number, usd: number) => `export const TEMPLATE = { budget: { maxTurns: ${turns}, maxBudgetUsd: ${usd} } };\n`;
    const path = "lib/playbooks/owner-templates.ts";
    const whats = mustAskEffects([{ path, before: { mode: "100644", text: template(20, 0.5) }, after: { mode: "100644", text: template(40, 1.5) } }]).map(({ what }) => what);
    expect(whats).toContain('The limit "budget.maxTurns" would go from 20 to 40.');
    expect(whats.find((what) => what.includes("maxBudgetUsd"))).toMatch(/^The spending limit ".*maxBudgetUsd" would go from \$0\.5 to \$1\.5\.$/);
  });
});
