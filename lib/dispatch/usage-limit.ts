import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";

/**
 * Recognises "the Claude subscription is used up for now" errors, so the dispatcher waits instead of counting them as
 * failures of a task. The CLI's exact wording is not verified (sessions have no Claude login): anything not recognised
 * is treated as an ordinary failure, with backoff.
 */
export const DEFAULT_USAGE_WAIT_MS = 30 * 60_000;
const MAX_USAGE_WAIT_MS = 7 * 24 * 60 * 60_000;
const METADATA_KEY = "dispatch_usage_limit_until";

const LIMIT_PATTERN =
  /(claude( ai)? usage limit|usage limit (reached|exceeded)|(hit|reached) your (usage |session |weekly |5-hour )?limit|\b(5-hour|weekly|session) limit (reached|exceeded)|rate[_ -]limit(_error| exceeded| reached)|too many requests)/i;

export interface UsageLimit {
  /** When to try again. */
  until: Date;
}

/** Reset time as an epoch (`...limit reached|1735689600`), an ISO date, or a clock time ("resets at 3pm", read as UTC). */
function resetTime(text: string, now: Date): Date | undefined {
  const epoch = /\|\s*(\d{10})\b/.exec(text);
  if (epoch) {
    return new Date(Number(epoch[1]) * 1000);
  }
  const iso = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z)\b/.exec(text);
  if (iso) {
    return new Date(iso[1]);
  }
  const clock = /\bresets?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  if (clock) {
    const hour = (Number(clock[1]) % 12) + (clock[3].toLowerCase() === "pm" ? 12 : 0);
    const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour, Number(clock[2] ?? 0)));
    return at > now ? at : new Date(at.getTime() + 24 * 60 * 60_000);
  }
  return undefined;
}

export function classifyUsageLimit(text: string | undefined, now: Date = new Date()): UsageLimit | undefined {
  if (!text || !LIMIT_PATTERN.test(text)) {
    return undefined;
  }
  const stated = resetTime(text, now);
  const wait = stated ? stated.getTime() - now.getTime() : DEFAULT_USAGE_WAIT_MS;
  const usable = Number.isFinite(wait) && wait > 0 && wait <= MAX_USAGE_WAIT_MS ? wait : DEFAULT_USAGE_WAIT_MS;
  return { until: new Date(now.getTime() + usable) };
}

/** Records the wait when `text` is a usage-limit error. The subscription is shared, so it holds for every project. */
export function noteUsageLimit(text: string | undefined, now: Date = new Date()): UsageLimit | undefined {
  const limit = classifyUsageLimit(text, now);
  if (limit && limit.until > (usageLimitedUntil(now) ?? now)) {
    writeMetadataValue(METADATA_KEY, limit.until.toISOString());
  }
  return limit;
}

/** A wait is stored but its end cannot be read: `usageLimitedUntil` then reports none. */
export function usageLimitUnreadable(): boolean {
  const stored = readMetadataValue(METADATA_KEY);
  return Boolean(stored) && Number.isNaN(Date.parse(stored!));
}

export function usageLimitedUntil(now: Date = new Date()): Date | undefined {
  const stored = readMetadataValue(METADATA_KEY);
  const until = stored ? new Date(stored) : undefined;
  return until && until > now ? until : undefined;
}
