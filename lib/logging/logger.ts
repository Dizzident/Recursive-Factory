import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";

import { REDACTED, isSecretKey, redactTokenShapes } from "./redaction-patterns";

export type LogMeta = Record<string, unknown>;

export interface AppLogger {
  debug: (message: string, meta?: LogMeta) => void;
  info: (message: string, meta?: LogMeta) => void;
  warn: (message: string, meta?: LogMeta) => void;
  error: (message: string, meta?: LogMeta) => void;
  withRequestContext: (context: LogMeta) => AppLogger;
}


function redactValue(value: unknown, keyHint?: string, seen: WeakSet<object> = new WeakSet()): unknown {
  if (keyHint && isSecretKey(keyHint)) {
    return REDACTED;
  }

  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return redactTokenShapes(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => redactValue(entry, undefined, seen));
  }

  if (value instanceof Error) {
    return serializeError(value);
  }

  if (typeof value === "object") {
    if (seen.has(value as object)) {
      return "[Circular]";
    }
    seen.add(value as object);

    const obj = value as Record<string, unknown>;
    const redacted: Record<string, unknown> = {};
    for (const [key, nestedValue] of Object.entries(obj)) {
      redacted[key] = redactValue(nestedValue, key, seen);
    }
    return redacted;
  }

  return String(value);
}

export function redactMeta(meta?: LogMeta): LogMeta | undefined {
  if (!meta) {
    return undefined;
  }
  return redactValue(meta) as LogMeta;
}

/** The most characters of an error's message or stack that reach a log line. */
export const MAX_LOGGED_ERROR_CHARS = 4000;

/**
 * Keeps the start of a long text. An error can carry a whole command output: one 1 MiB message once made a 2 MB log
 * line, which GitHub's runner then took about half an hour to pass through (2026-12-23). Token shapes are redacted
 * before the cut, so a cut can never leave part of a token that the pattern would no longer match.
 */
function capErrorText(text: string): string {
  const redacted = redactTokenShapes(text);
  return redacted.length <= MAX_LOGGED_ERROR_CHARS ? redacted : `${redacted.slice(0, MAX_LOGGED_ERROR_CHARS)}…[${redacted.length - MAX_LOGGED_ERROR_CHARS} more characters omitted]`;
}

export function serializeError(error: unknown): LogMeta {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: capErrorText(error.message),
      stack: error.stack === undefined ? undefined : capErrorText(error.stack)
    };
  }

  if (typeof error === "object" && error) {
    return {
      message: "Non-Error throwable",
      value: redactValue(error)
    };
  }

  return {
    message: capErrorText(String(error))
  };
}

let loggerSingleton: winston.Logger | null = null;
let resolvedLogDir = "/srv/recursive-factory/logs";

function getLogLevel(): string {
  return process.env.RF_LOG_LEVEL?.trim() || "info";
}

function getConfiguredLogDir(): string {
  return process.env.RF_LOG_DIR?.trim() || "/srv/recursive-factory/logs";
}

function getConfiguredRetentionDaysRaw(): number {
  return Number(process.env.RF_LOG_RETENTION_DAYS || "14");
}

function isConsoleLoggingEnabled(): boolean {
  return process.env.RF_LOG_ENABLE_CONSOLE !== "0";
}

function isFileLoggingEnabled(): boolean {
  return process.env.RF_LOG_ENABLE_FILE !== "0";
}

function resolveRetentionDays(): number {
  const retentionDays = getConfiguredRetentionDaysRaw();
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
    return 14;
  }
  return Math.floor(retentionDays);
}

function resolveLogDir(): string {
  if (process.env.RF_LOG_DIR?.trim()) {
    return process.env.RF_LOG_DIR.trim();
  }

  if (process.env.NODE_ENV === "test") {
    return join(process.cwd(), ".data", "test-logs");
  }

  if (typeof process.getuid === "function" && process.getuid() !== 0) {
    return join(process.cwd(), ".data", "logs");
  }

  return getConfiguredLogDir();
}

function buildWinstonLogger(): winston.Logger {
  resolvedLogDir = resolveLogDir();
  const transports: winston.transport[] = [];
  const logLevel = getLogLevel();

  if (isConsoleLoggingEnabled()) {
    transports.push(
      new winston.transports.Console({
        level: logLevel,
        stderrLevels: ["error"],
        format: winston.format.combine(winston.format.timestamp(), winston.format.errors({ stack: true }), winston.format.json())
      })
    );
  }

  if (isFileLoggingEnabled()) {
    try {
      mkdirSync(resolvedLogDir, { recursive: true });
      transports.push(
        new DailyRotateFile({
          level: logLevel,
          dirname: resolvedLogDir,
          filename: "app-%DATE%.log",
          datePattern: "YYYY-MM-DD",
          maxFiles: `${resolveRetentionDays()}d`,
          zippedArchive: false,
          format: winston.format.combine(winston.format.timestamp(), winston.format.errors({ stack: true }), winston.format.json())
        })
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (process.env.NODE_ENV === "production") {
        throw new Error(`Unable to initialize file logging at ${resolvedLogDir}: ${message}`, { cause: error });
      }
      transports.push(
        new winston.transports.Console({
          level: logLevel,
          stderrLevels: ["error"],
          format: winston.format.combine(winston.format.timestamp(), winston.format.errors({ stack: true }), winston.format.json())
        })
      );
    }
  }

  return winston.createLogger({
    level: logLevel,
    defaultMeta: {
      service: "recursive-factory",
      pid: process.pid
    },
    transports
  });
}

function getWinstonLogger(): winston.Logger {
  if (!loggerSingleton) {
    loggerSingleton = buildWinstonLogger();
  }
  return loggerSingleton;
}

class ScopedLogger implements AppLogger {
  constructor(
    private readonly scope: string,
    private readonly context: LogMeta = {}
  ) {}

  withRequestContext(context: LogMeta): AppLogger {
    return new ScopedLogger(this.scope, { ...this.context, ...context });
  }

  debug(message: string, meta?: LogMeta): void {
    this.write("debug", message, meta);
  }

  info(message: string, meta?: LogMeta): void {
    this.write("info", message, meta);
  }

  warn(message: string, meta?: LogMeta): void {
    this.write("warn", message, meta);
  }

  error(message: string, meta?: LogMeta): void {
    this.write("error", message, meta);
  }

  private write(level: "debug" | "info" | "warn" | "error", message: string, meta?: LogMeta): void {
    const sanitized = redactMeta({
      scope: this.scope,
      ...this.context,
      ...(meta || {})
    });
    getWinstonLogger().log(level, message, sanitized);
  }
}

export function getLogger(scope: string): AppLogger {
  return new ScopedLogger(scope);
}

export function getLogDirectory(): string {
  return resolvedLogDir || resolveLogDir();
}

export function createRequestId(): string {
  return randomUUID();
}

export function __resetLoggerForTests(): void {
  loggerSingleton?.close();
  loggerSingleton = null;
  resolvedLogDir = getConfiguredLogDir();
}
