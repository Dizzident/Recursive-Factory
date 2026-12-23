import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it, vi } from "vitest";

import { getLogger, __resetLoggerForTests, MAX_LOGGED_ERROR_CHARS, redactMeta, serializeError } from "@/lib/logging/logger";

const previousEnv = {
  RF_LOG_DIR: process.env.RF_LOG_DIR,
  RF_LOG_ENABLE_FILE: process.env.RF_LOG_ENABLE_FILE,
  RF_LOG_ENABLE_CONSOLE: process.env.RF_LOG_ENABLE_CONSOLE,
  RF_LOG_LEVEL: process.env.RF_LOG_LEVEL,
  RF_LOG_RETENTION_DAYS: process.env.RF_LOG_RETENTION_DAYS
};

afterEach(() => {
  vi.unstubAllEnvs();
  process.env.RF_LOG_DIR = previousEnv.RF_LOG_DIR;
  process.env.RF_LOG_ENABLE_FILE = previousEnv.RF_LOG_ENABLE_FILE;
  process.env.RF_LOG_ENABLE_CONSOLE = previousEnv.RF_LOG_ENABLE_CONSOLE;
  process.env.RF_LOG_LEVEL = previousEnv.RF_LOG_LEVEL;
  process.env.RF_LOG_RETENTION_DAYS = previousEnv.RF_LOG_RETENTION_DAYS;
  __resetLoggerForTests();
});

describe("logger", () => {
  it("redacts sensitive metadata fields", () => {
    const redacted = redactMeta({
      token: "abc",
      nested: { password: "pw", keep: "yes" },
      headers: { authorization: "Bearer secret" }
    });

    expect(redacted?.token).toBe("[REDACTED]");
    expect((redacted?.nested as Record<string, unknown>).password).toBe("[REDACTED]");
    expect(((redacted?.headers as Record<string, unknown>).authorization)).toBe("[REDACTED]");
    expect((redacted?.nested as Record<string, unknown>).keep).toBe("yes");
  });

  it("serializes errors and unknown throwables", () => {
    const serializedError = serializeError(new Error("boom"));
    expect(serializedError.message).toBe("boom");
    expect(serializedError.name).toBe("Error");

    const serializedUnknown = serializeError({ reason: "bad", secret: "abc" });
    expect(serializedUnknown.message).toBe("Non-Error throwable");
    expect((serializedUnknown.value as Record<string, unknown>).secret).toBe("[REDACTED]");
  });

  describe("long error text", () => {
    const TOKEN = `ghp_${"A1b2C3d4E5".repeat(3)}abcdef`;

    it("keeps a short message and stack as they are, with the same fields", () => {
      const error = new Error("short");
      const serialized = serializeError(error);
      expect(Object.keys(serialized)).toEqual(["name", "message", "stack"]);
      expect(serialized.message).toBe("short");
      expect(serialized.stack).toBe(error.stack);
    });

    it("caps a 1 MiB message and stack, and says how much was left out", () => {
      const error = new Error(`# Security change log\n${"x".repeat(1_048_576)}`);
      const serialized = serializeError(error);
      const message = serialized.message as string;
      expect(message.length).toBeLessThan(MAX_LOGGED_ERROR_CHARS + 60);
      expect(message.startsWith("# Security change log\nxxx")).toBe(true);
      expect(message).toMatch(new RegExp(`…\\[${error.message.length - MAX_LOGGED_ERROR_CHARS} more characters omitted\\]$`));
      expect((serialized.stack as string).length).toBeLessThan(MAX_LOGGED_ERROR_CHARS + 60);
      expect(JSON.stringify(serialized).length).toBeLessThan(3 * MAX_LOGGED_ERROR_CHARS);
    });

    it("keeps a message of exactly the limit whole", () => {
      const serialized = serializeError(new Error("y".repeat(MAX_LOGGED_ERROR_CHARS)));
      expect(serialized.message).toBe("y".repeat(MAX_LOGGED_ERROR_CHARS));
    });

    it("caps a long thrown string too", () => {
      expect((serializeError("z".repeat(50_000)).message as string).length).toBeLessThan(MAX_LOGGED_ERROR_CHARS + 60);
    });

    // A cut must never leave part of a token that the redaction pattern would then no longer match. `at` is where the
    // token starts; the pattern needs a word boundary before it, as in real output.
    it.each([
      ["across the cut", MAX_LOGGED_ERROR_CHARS - 10],
      ["ending exactly at the cut", MAX_LOGGED_ERROR_CHARS - TOKEN.length],
      ["starting just before the cut", MAX_LOGGED_ERROR_CHARS - 1],
      ["well before the cut", 100]
    ])("redacts a token %s", (_name, at) => {
      const text = `${"p".repeat(at - 1)} ${TOKEN} ${"q".repeat(10_000)}`;
      expect(text.indexOf(TOKEN)).toBe(at);
      for (const serialized of [serializeError(new Error(text)), serializeError(text)]) {
        const json = JSON.stringify(serialized);
        expect(json).not.toContain("ghp_");
        expect(json).not.toContain("A1b2C3d4E5");
      }
    });

    it("redacts a token in the stack before capping it", () => {
      const error = new Error("boom");
      error.stack = `${"s".repeat(MAX_LOGGED_ERROR_CHARS - 9)} ${TOKEN}\n    at somewhere`;
      const stack = serializeError(error).stack as string;
      expect(stack).not.toContain("ghp_");
      expect(stack).not.toContain("A1b2C3d4E5");
    });

    it("keeps a capped error out of the log line through the logger", () => {
      const meta = redactMeta({ error: serializeError(new Error(`${TOKEN} ${"x".repeat(2_000_000)}`)) });
      const json = JSON.stringify(meta);
      expect(json.length).toBeLessThan(3 * MAX_LOGGED_ERROR_CHARS);
      expect(json).not.toContain("ghp_");
    });
  });

  it("writes daily-rotated file logs and keeps console transport enabled", async () => {
    const logDir = mkdtempSync(join(tmpdir(), "rf-log-test-"));
    process.env.RF_LOG_DIR = logDir;
    process.env.RF_LOG_ENABLE_FILE = "1";
    process.env.RF_LOG_ENABLE_CONSOLE = "1";
    process.env.RF_LOG_RETENTION_DAYS = "14";
    process.env.RF_LOG_LEVEL = "info";
    __resetLoggerForTests();

    const logger = getLogger("tests.logger");
    logger.info("integration write", { requestId: "req-1" });

    await new Promise((resolve) => setTimeout(resolve, 100));
    const files = readdirSync(logDir);
    expect(files.some((file) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(file))).toBe(true);

    // The rotator records its retention rule in an audit file next to the logs.
    const audit = files.find((file) => file.endsWith("-audit.json"))!;
    expect(JSON.parse(readFileSync(join(logDir, audit), "utf8")).keep).toEqual({ days: true, amount: 14 });

    rmSync(logDir, { recursive: true, force: true });
  });

  it("fails startup in production when file logging cannot start, keeping the original error as the cause", () => {
    const root = mkdtempSync(join(tmpdir(), "rf-log-test-"));
    writeFileSync(join(root, "not-a-directory"), "");
    const logDir = join(root, "not-a-directory", "logs");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RF_LOG_DIR", logDir);
    vi.stubEnv("RF_LOG_ENABLE_FILE", "1");
    vi.stubEnv("RF_LOG_ENABLE_CONSOLE", "0");
    __resetLoggerForTests();

    let thrown: unknown;
    try {
      getLogger("tests.logger").info("never written", { token: "do-not-leak" });
    } catch (error) {
      thrown = error;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    const failure = thrown as Error & { cause?: NodeJS.ErrnoException };
    expect(failure.message).toContain(`Unable to initialize file logging at ${logDir}`);
    expect(failure.cause?.code).toBe("ENOTDIR");
    // The serialized shape is unchanged: the cause is not added to log records.
    expect(Object.keys(serializeError(failure))).toEqual(["name", "message", "stack"]);
    expect(JSON.stringify(serializeError(failure))).not.toContain("do-not-leak");
  });
});
