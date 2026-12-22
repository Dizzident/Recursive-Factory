import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { nextCronRun } from "@/lib/cron";
import { getDb } from "@/lib/db/connection";
import { getLogger } from "@/lib/logging/logger";
import { getSystemSettings } from "@/lib/mock-db";
import type { SystemSettings } from "@/lib/types";

const LOCK_KEY = "scheduler_dispatch";
const EXECUTION_TIMEZONE = "UTC";
const POLL_INTERVAL_MS = Number(process.env.RF_SCHEDULER_POLL_MS || "60000");
const LOCK_TTL_MS = Number(process.env.RF_SCHEDULER_LOCK_TTL_MS || "120000");

/**
 * Process-wide scheduler state. Next.js can load this module more than once (the instrumentation hook that starts the
 * runtime at boot and the route bundles that edit schedules); keeping the state on globalThis makes them share one
 * registry, one timer and one lock owner.
 */
interface SchedulerState {
  started: boolean;
  tickInProgress: boolean;
  timer: NodeJS.Timeout | null;
  ownerId: string;
  registry: Map<string, JobDefinition>;
}
const globalScheduler = globalThis as typeof globalThis & { __rfScheduler?: SchedulerState };
const schedulerState = (globalScheduler.__rfScheduler ??= {
  started: false,
  tickInProgress: false,
  timer: null,
  ownerId: randomUUID(),
  registry: new Map()
});
const ownerId = schedulerState.ownerId;

export type ScheduleKind = "daily_midnight" | "cron";

export interface JobResult {
  status: "success" | "failed";
  output?: string;
  error?: string;
}

export interface JobDefinition {
  key: string;
  scheduleKind: ScheduleKind;
  /** 5-field UTC cron expression; required when scheduleKind is "cron". */
  cronExpression?: string;
  isEnabled: (settings: SystemSettings) => boolean;
  run: () => Promise<JobResult>;
}

interface ScheduledJobRow {
  job_key: string;
  enabled: number;
  schedule_kind: ScheduleKind;
  cron_expression: string | null;
  timezone: string;
  last_run_at: string | null;
  next_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
}

const jobRegistry = schedulerState.registry;
const logger = getLogger("scheduler");

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function nowIso(): string {
  return new Date().toISOString();
}

function validateTimezone(timezone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone }).format();
    return timezone;
  } catch {
    return "UTC";
  }
}

function toZonedParts(date: Date, timezone: string): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  });
  const parts = formatter.formatToParts(date);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value || "0");
  return {
    year: value("year"),
    month: value("month"),
    day: value("day"),
    hour: value("hour"),
    minute: value("minute"),
    second: value("second")
  };
}

function zonedDateTimeToUtc(year: number, month: number, day: number, hour: number, minute: number, second: number, timezone: string): Date {
  let guess = Date.UTC(year, month - 1, day, hour, minute, second);
  for (let i = 0; i < 5; i += 1) {
    const parts = toZonedParts(new Date(guess), timezone);
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const target = Date.UTC(year, month - 1, day, hour, minute, second);
    const delta = target - represented;
    guess += delta;
    if (delta === 0) {
      break;
    }
  }
  return new Date(guess);
}

function nextLocalDay(year: number, month: number, day: number): { year: number; month: number; day: number } {
  const utc = new Date(Date.UTC(year, month - 1, day) + 24 * 60 * 60 * 1000);
  return {
    year: utc.getUTCFullYear(),
    month: utc.getUTCMonth() + 1,
    day: utc.getUTCDate()
  };
}

export function computeNextRunAt(
  job: Pick<ScheduledJobRow, "schedule_kind"> & { cron_expression?: string | null },
  now: Date,
  timezone: string
): string {
  const validTimezone = validateTimezone(timezone);
  if (job.schedule_kind === "cron") {
    // Cron schedules are always evaluated in UTC, independent of the display timezone.
    if (!job.cron_expression) {
      throw new Error("Cron job without a cron expression.");
    }
    return nextCronRun(job.cron_expression, now).toISOString();
  }
  if (job.schedule_kind !== "daily_midnight") {
    throw new Error(`Unsupported schedule kind: ${job.schedule_kind}`);
  }

  const local = toZonedParts(now, validTimezone);
  const todayMidnightUtc = zonedDateTimeToUtc(local.year, local.month, local.day, 0, 0, 0, validTimezone);
  if (now.getTime() < todayMidnightUtc.getTime()) {
    return todayMidnightUtc.toISOString();
  }
  const tomorrow = nextLocalDay(local.year, local.month, local.day);
  return zonedDateTimeToUtc(tomorrow.year, tomorrow.month, tomorrow.day, 0, 0, 0, validTimezone).toISOString();
}

export function reconcileMissedRun(job: Pick<ScheduledJobRow, "next_run_at">, now: Date): boolean {
  if (!job.next_run_at) {
    return false;
  }
  const next = Date.parse(job.next_run_at);
  return Number.isFinite(next) && now.getTime() >= next;
}

function acquireDispatchLock(now: Date): boolean {
  const database = getDb();
  const expiresAt = new Date(now.getTime() + LOCK_TTL_MS).toISOString();
  const updatedAt = now.toISOString();

  const tx = database.transaction(() => {
    const existing = database.prepare("SELECT expires_at FROM scheduler_locks WHERE lock_key = ?").get(LOCK_KEY) as { expires_at: string } | undefined;
    if (existing) {
      const expiresMs = Date.parse(existing.expires_at);
      if (Number.isFinite(expiresMs) && expiresMs > now.getTime()) {
        return false;
      }
      database
        .prepare("UPDATE scheduler_locks SET owner_id = ?, expires_at = ?, updated_at = ? WHERE lock_key = ?")
        .run(ownerId, expiresAt, updatedAt, LOCK_KEY);
      return true;
    }

    database
      .prepare("INSERT INTO scheduler_locks (lock_key, owner_id, expires_at, updated_at) VALUES (?, ?, ?, ?)")
      .run(LOCK_KEY, ownerId, expiresAt, updatedAt);
    return true;
  });

  return tx();
}

function releaseDispatchLock(): void {
  getDb().prepare("DELETE FROM scheduler_locks WHERE lock_key = ? AND owner_id = ?").run(LOCK_KEY, ownerId);
}

function getScheduledJobRow(jobKey: string): ScheduledJobRow | undefined {
  return getDb().prepare("SELECT * FROM scheduled_jobs WHERE job_key = ?").get(jobKey) as ScheduledJobRow | undefined;
}

function upsertScheduledJob(input: {
  jobKey: string;
  enabled: boolean;
  scheduleKind: ScheduleKind;
  cronExpression?: string | null;
  timezone: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastStatus?: "success" | "failed";
  lastError?: string;
}): void {
  getDb()
    .prepare(
      `
      INSERT INTO scheduled_jobs (
        job_key, enabled, schedule_kind, cron_expression, timezone, last_run_at, next_run_at, last_status, last_error, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(job_key) DO UPDATE SET
        enabled = excluded.enabled,
        schedule_kind = excluded.schedule_kind,
        cron_expression = excluded.cron_expression,
        timezone = excluded.timezone,
        last_run_at = COALESCE(excluded.last_run_at, scheduled_jobs.last_run_at),
        next_run_at = excluded.next_run_at,
        last_status = COALESCE(excluded.last_status, scheduled_jobs.last_status),
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `
    )
    .run(
      input.jobKey,
      input.enabled ? 1 : 0,
      input.scheduleKind,
      input.cronExpression ?? null,
      validateTimezone(input.timezone),
      input.lastRunAt ?? null,
      input.nextRunAt,
      input.lastStatus ?? null,
      input.lastError ?? null,
      nowIso()
    );
}

function insertJobRun(input: {
  id: string;
  jobKey: string;
  startedAt: string;
  status: "running" | "success" | "failed";
  output?: string;
  error?: string;
  finishedAt?: string;
}): void {
  getDb()
    .prepare(
      `
      INSERT INTO job_runs (id, job_key, started_at, finished_at, status, output, error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `
    )
    .run(input.id, input.jobKey, input.startedAt, input.finishedAt ?? null, input.status, input.output ?? null, input.error ?? null);
}

function updateJobRunFinished(input: {
  id: string;
  status: "success" | "failed";
  output?: string;
  error?: string;
}): void {
  getDb()
    .prepare("UPDATE job_runs SET finished_at = ?, status = ?, output = ?, error = ? WHERE id = ?")
    .run(nowIso(), input.status, input.output ?? null, input.error ?? null, input.id);
}

function ensureJobSeeded(job: JobDefinition, settings: SystemSettings, now: Date): ScheduledJobRow {
  const existing = getScheduledJobRow(job.key);
  const timezone = validateTimezone(settings.schedulerTimezone);
  const enabled = settings.schedulerEnabled && job.isEnabled(settings);

  const cronExpression = job.scheduleKind === "cron" ? (job.cronExpression ?? null) : null;

  if (!existing) {
    const nextRunAt = computeNextRunAt({ schedule_kind: job.scheduleKind, cron_expression: cronExpression }, now, EXECUTION_TIMEZONE);
    upsertScheduledJob({
      jobKey: job.key,
      enabled,
      scheduleKind: job.scheduleKind,
      cronExpression,
      timezone,
      nextRunAt
    });
    return getScheduledJobRow(job.key) as ScheduledJobRow;
  }

  // A changed schedule invalidates the stored next run.
  const scheduleChanged = existing.schedule_kind !== job.scheduleKind || (existing.cron_expression ?? null) !== cronExpression;
  const nextRunAt =
    !scheduleChanged && existing.next_run_at
      ? existing.next_run_at
      : computeNextRunAt({ schedule_kind: job.scheduleKind, cron_expression: cronExpression }, now, EXECUTION_TIMEZONE);
  upsertScheduledJob({
    jobKey: job.key,
    enabled,
    scheduleKind: job.scheduleKind,
    cronExpression,
    timezone,
    nextRunAt,
    lastRunAt: existing.last_run_at ?? undefined,
    lastStatus: (existing.last_status as "success" | "failed" | null) ?? undefined,
    lastError: existing.last_error ?? undefined
  });
  return getScheduledJobRow(job.key) as ScheduledJobRow;
}

export function registerJob(definition: JobDefinition): void {
  if (definition.scheduleKind === "cron" && !definition.cronExpression) {
    throw new Error(`Cron job ${definition.key} needs a cron expression.`);
  }
  jobRegistry.set(definition.key, definition);
}

/** Removes a job from the registry and forgets its stored schedule (run history is kept). */
export function unregisterJob(key: string): void {
  jobRegistry.delete(key);
  getDb().prepare("DELETE FROM scheduled_jobs WHERE job_key = ?").run(key);
}

export function listRegisteredJobKeys(): string[] {
  return [...jobRegistry.keys()];
}

export interface ScheduledJobStatus {
  jobKey: string;
  enabled: boolean;
  scheduleKind: string;
  cronExpression: string | null;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
}

export function listScheduledJobStatuses(): ScheduledJobStatus[] {
  const rows = getDb().prepare("SELECT * FROM scheduled_jobs ORDER BY job_key").all() as ScheduledJobRow[];
  return rows.map((row) => ({
    jobKey: row.job_key,
    enabled: row.enabled === 1,
    scheduleKind: row.schedule_kind,
    cronExpression: row.cron_expression,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error
  }));
}

export function getScheduledJobNextRun(jobKey: string): string | null {
  return getScheduledJobRow(jobKey)?.next_run_at ?? null;
}

export async function runDueJobsOnce(): Promise<void> {
  if (schedulerState.tickInProgress || jobRegistry.size === 0) {
    return;
  }
  const now = new Date();
  if (!acquireDispatchLock(now)) {
    return;
  }

  schedulerState.tickInProgress = true;
  try {
    const settings = getSystemSettings();
    if (!settings.schedulerEnabled) {
      return;
    }

    for (const job of jobRegistry.values()) {
      const row = ensureJobSeeded(job, settings, now);
      if (!row.enabled) {
        continue;
      }

      if (!reconcileMissedRun(row, now)) {
        continue;
      }

      const runId = randomUUID();
      const startedAt = nowIso();
      insertJobRun({
        id: runId,
        jobKey: job.key,
        startedAt,
        status: "running"
      });

      try {
        const result = await job.run();
        updateJobRunFinished({
          id: runId,
          status: result.status,
          output: result.output,
          error: result.error
        });
        upsertScheduledJob({
          jobKey: job.key,
          enabled: true,
          scheduleKind: row.schedule_kind,
          cronExpression: row.cron_expression,
          timezone: row.timezone,
          lastRunAt: startedAt,
          lastStatus: result.status,
          lastError: result.error,
          nextRunAt: computeNextRunAt(row, new Date(), EXECUTION_TIMEZONE)
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        updateJobRunFinished({
          id: runId,
          status: "failed",
          error: message
        });
        upsertScheduledJob({
          jobKey: job.key,
          enabled: true,
          scheduleKind: row.schedule_kind,
          cronExpression: row.cron_expression,
          timezone: row.timezone,
          lastRunAt: startedAt,
          lastStatus: "failed",
          lastError: message,
          nextRunAt: computeNextRunAt(row, new Date(), EXECUTION_TIMEZONE)
        });
      }
    }
  } finally {
    schedulerState.tickInProgress = false;
    releaseDispatchLock();
  }
}

function startSchedulerTimer(): void {
  if (schedulerState.timer) {
    return;
  }
  schedulerState.timer = setInterval(() => {
    runDueJobsOnce().catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("tick failed", { message });
    });
  }, POLL_INTERVAL_MS);
  schedulerState.timer.unref();
}

export function ensureSchedulerStarted(): void {
  if (schedulerState.started || isTestRuntime()) {
    return;
  }
  schedulerState.started = true;
  startSchedulerTimer();
  // Catch up missed runs quickly on startup.
  runDueJobsOnce().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    logger.error("startup run failed", { message });
  });
}

export function resetSchedulerForTests(): void {
  if (schedulerState.timer) {
    clearInterval(schedulerState.timer);
    schedulerState.timer = null;
  }
  schedulerState.started = false;
  schedulerState.tickInProgress = false;
  jobRegistry.clear();
  getDb().prepare("DELETE FROM scheduler_locks WHERE lock_key = ?").run(LOCK_KEY);
  // Stored schedules would otherwise leak from one test (or test run) into the next.
  getDb().prepare("DELETE FROM scheduled_jobs").run();
  getDb().prepare("DELETE FROM job_runs").run();
}

interface RunCommandInput {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const ALLOWED_COMMANDS = new Set(["npm", "claude"]);

const MAINTENANCE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR"
];

/**
 * The environment for maintenance commands. They can run as root and run third-party code (install scripts), so this is
 * an allow list: app secrets, the Claude login, RF_* and anything added later stay out until listed here.
 */
export function buildMaintenanceEnv(source: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of MAINTENANCE_ENV_KEYS) {
    const value = source[key];
    if (value?.trim()) {
      env[key] = value;
    }
  }
  return env as NodeJS.ProcessEnv;
}

export async function runAllowlistedCommand(input: RunCommandInput): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!ALLOWED_COMMANDS.has(input.command)) {
    throw new Error(`Disallowed command: ${input.command}`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      env: buildMaintenanceEnv({ ...process.env, ...input.env }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    if (input.timeoutMs && input.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, input.timeoutMs);
      timer.unref();
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: string | Buffer) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      reject(error);
    });

    child.on("exit", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (timedOut) {
        resolve({
          code: code ?? 124,
          stdout,
          stderr: `${stderr}\nCommand timed out.`
        });
        return;
      }
      resolve({
        code: code ?? 1,
        stdout,
        stderr
      });
    });
  });
}
