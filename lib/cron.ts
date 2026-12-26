/**
 * Small dependency-free 5-field cron parser. Everything is evaluated in UTC.
 * Fields: minute hour day-of-month month day-of-week. Supports lists, ranges, steps, month/day names and
 * the classic DOM/DOW rule: when both are restricted a time matches if EITHER matches.
 */

export interface ParsedCron {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  names?: string[];
  nameOffset?: number;
}

const FIELDS: FieldSpec[] = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day-of-month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: MONTH_NAMES, nameOffset: 1 },
  { label: "day-of-week", min: 0, max: 7, names: DAY_NAMES, nameOffset: 0 }
];

function parseValue(raw: string, spec: FieldSpec): number {
  const lower = raw.toLowerCase();
  if (spec.names) {
    const index = spec.names.indexOf(lower);
    if (index !== -1) {
      return index + (spec.nameOffset ?? 0);
    }
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${spec.label} value "${raw}".`);
  }
  const value = Number(raw);
  if (value < spec.min || value > spec.max) {
    throw new Error(`${spec.label} value ${value} is out of range (${spec.min}-${spec.max}).`);
  }
  return value;
}

function parseField(field: string, spec: FieldSpec): { values: number[]; restricted: boolean } {
  if (!field) {
    throw new Error(`Empty ${spec.label} field.`);
  }
  const values = new Set<number>();
  let restricted = false;

  for (const part of field.split(",")) {
    if (!part) {
      throw new Error(`Empty list item in ${spec.label} field.`);
    }
    const [rangePart, stepPart, extra] = part.split("/");
    if (extra !== undefined) {
      throw new Error(`Invalid step in ${spec.label} field "${part}".`);
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) {
        throw new Error(`Invalid step "${stepPart}" in ${spec.label} field.`);
      }
      step = Number(stepPart);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = spec.min;
      end = spec.max === 7 ? 6 : spec.max;
      if (stepPart === undefined) {
        // plain "*" does not restrict; "*/n" is still unrestricted for DOM/DOW purposes only when n is 1
      } else if (step > 1) {
        restricted = true;
      }
    } else if (rangePart.includes("-")) {
      const [from, to, more] = rangePart.split("-");
      if (more !== undefined || !from || !to) {
        throw new Error(`Invalid range "${rangePart}" in ${spec.label} field.`);
      }
      start = parseValue(from, spec);
      end = parseValue(to, spec);
      if (start > end) {
        throw new Error(`Range ${rangePart} in ${spec.label} field is reversed.`);
      }
      restricted = true;
    } else {
      start = parseValue(rangePart, spec);
      // "5/10" means from 5 to the end of the range in steps of 10
      end = stepPart !== undefined ? (spec.max === 7 ? 6 : spec.max) : start;
      restricted = true;
    }

    for (let value = start; value <= end; value += step) {
      values.add(spec.max === 7 && value === 7 ? 0 : value);
    }
  }

  return { values: [...values].sort((a, b) => a - b), restricted };
}

export function parseCron(expression: string): ParsedCron {
  if (typeof expression !== "string") {
    throw new Error("Cron expression must be a string.");
  }
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5 || fields[0] === "") {
    throw new Error("Cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week).");
  }
  const parsed = fields.map((field, index) => parseField(field, FIELDS[index]));
  return {
    minutes: parsed[0].values,
    hours: parsed[1].values,
    daysOfMonth: parsed[2].values,
    months: parsed[3].values,
    daysOfWeek: parsed[4].values,
    domRestricted: parsed[2].restricted,
    dowRestricted: parsed[4].restricted
  };
}

/** Returns an error message, or undefined when the expression is valid. */
export function validateCron(expression: string): string | undefined {
  try {
    const parsed = parseCron(expression);
    // Reject expressions that can never fire, e.g. "0 0 31 2 *".
    if (!parsed.dowRestricted && parsed.domRestricted && !hasPossibleDay(parsed)) {
      return "Cron expression never matches a real calendar date.";
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const MAX_DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function hasPossibleDay(cron: ParsedCron): boolean {
  return cron.months.some((month) => cron.daysOfMonth.some((day) => day <= MAX_DAYS_IN_MONTH[month - 1]));
}

function dayMatches(cron: ParsedCron, date: Date): boolean {
  const domMatch = cron.daysOfMonth.includes(date.getUTCDate());
  const dowMatch = cron.daysOfWeek.includes(date.getUTCDay());
  if (cron.domRestricted && cron.dowRestricted) {
    return domMatch || dowMatch;
  }
  if (cron.domRestricted) {
    return domMatch;
  }
  if (cron.dowRestricted) {
    return dowMatch;
  }
  return true;
}

/** First fire time strictly after `after`, in UTC. Searches up to ~8 years ahead (leap-day schedules). */
export function nextCronRun(expression: string, after: Date): Date {
  const cron = parseCron(expression);
  const limit = after.getTime() + 8 * 366 * 24 * 60 * 60 * 1000;
  // Start at the next whole minute.
  let cursor = new Date(Math.floor(after.getTime() / 60_000) * 60_000 + 60_000);

  while (cursor.getTime() <= limit) {
    if (!cron.months.includes(cursor.getUTCMonth() + 1)) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
      continue;
    }
    if (!dayMatches(cron, cursor)) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate() + 1));
      continue;
    }
    const hour = cron.hours.find((candidate) => candidate >= cursor.getUTCHours());
    if (hour === undefined) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate() + 1));
      continue;
    }
    if (hour > cursor.getUTCHours()) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), hour, 0));
    }
    const minute = cron.minutes.find((candidate) => candidate >= cursor.getUTCMinutes());
    if (minute === undefined) {
      cursor = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), cursor.getUTCHours() + 1, 0));
      continue;
    }
    return new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth(), cursor.getUTCDate(), cursor.getUTCHours(), minute));
  }
  throw new Error("Cron expression has no run time within the next 8 years.");
}

/** 28 years: every combination of date, weekday and leap day comes up in them. */
const CALENDAR_YEARS = [2001, 2028] as const;

/** How often an expression runs over the whole calendar, and in its busiest month. Throws for one that is not valid. */
export function countCronRuns(expression: string): { total: number; busiestMonth: number } {
  const cron = parseCron(expression);
  const perDay = cron.minutes.length * cron.hours.length;
  let [total, busiestMonth] = [0, 0];
  for (let year: number = CALENDAR_YEARS[0]; year <= CALENDAR_YEARS[1]; year += 1) {
    for (const month of cron.months) {
      let runs = 0;
      for (const date = new Date(Date.UTC(year, month - 1, 1)); date.getUTCMonth() === month - 1; date.setUTCDate(date.getUTCDate() + 1)) {
        if (dayMatches(cron, date)) runs += perDay;
      }
      total += runs;
      busiestMonth = Math.max(busiestMonth, runs);
    }
  }
  return { total, busiestMonth };
}
