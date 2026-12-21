import { describe, expect, it } from "vitest";

import { nextCronRun, parseCron, validateCron } from "@/lib/cron";

const iso = (expr: string, after: string) => nextCronRun(expr, new Date(after)).toISOString();

describe("cron parser", () => {
  it("parses lists, ranges, steps and names", () => {
    const parsed = parseCron("0,30 9-17/4 * jan-mar mon-fri");
    expect(parsed.minutes).toEqual([0, 30]);
    expect(parsed.hours).toEqual([9, 13, 17]);
    expect(parsed.months).toEqual([1, 2, 3]);
    expect(parsed.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parseCron("*/15 * * * *").minutes).toEqual([0, 15, 30, 45]);
    expect(parseCron("5/20 * * * *").minutes).toEqual([5, 25, 45]);
    expect(parseCron("0 0 * * 7").daysOfWeek).toEqual([0]);
  });

  it("rejects invalid expressions", () => {
    for (const bad of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "5-1 * * * *", "*/0 * * * *", "a * * * *", "1,,2 * * * *", "0 0 31 2 *", "1-2-3 * * * *"]) {
      expect(validateCron(bad), bad).toBeTruthy();
    }
    expect(validateCron("0 7 * * *")).toBeUndefined();
    expect(() => parseCron("nope")).toThrow();
  });

  it("finds the next run strictly after the reference time", () => {
    expect(iso("0 7 * * *", "2026-12-21T06:59:59Z")).toBe("2026-12-21T07:00:00.000Z");
    expect(iso("0 7 * * *", "2026-12-21T07:00:00Z")).toBe("2026-12-22T07:00:00.000Z");
    expect(iso("0 */4 * * *", "2026-12-21T21:10:00Z")).toBe("2026-12-22T00:00:00.000Z");
    expect(iso("*/5 * * * *", "2026-12-21T10:03:20Z")).toBe("2026-12-21T10:05:00.000Z");
  });

  it("rolls over month and year boundaries", () => {
    expect(iso("0 0 1 * *", "2026-12-31T23:59:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(iso("30 23 * * *", "2026-12-31T23:30:00Z")).toBe("2027-01-01T23:30:00.000Z");
    expect(iso("0 0 31 * *", "2026-01-31T00:00:00Z")).toBe("2026-03-31T00:00:00.000Z");
  });

  it("handles leap days", () => {
    expect(iso("0 0 29 2 *", "2026-03-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z");
  });

  it("uses day-of-week and the DOM/DOW OR rule", () => {
    // 2026-12-21 is a Monday
    expect(iso("0 9 * * 1", "2026-12-21T09:00:00Z")).toBe("2026-12-28T09:00:00.000Z");
    // 13th of the month OR any Friday
    expect(iso("0 0 13 * 5", "2026-12-21T00:00:00Z")).toBe("2026-12-25T00:00:00.000Z");
    expect(iso("0 0 13 * 5", "2026-12-26T00:00:00Z")).toBe("2027-01-01T00:00:00.000Z");
    expect(iso("0 0 13 * 5", "2027-01-09T00:00:00Z")).toBe("2027-01-13T00:00:00.000Z");
  });
});
