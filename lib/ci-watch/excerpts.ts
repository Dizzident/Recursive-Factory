/**
 * Turns the logs of failed CI jobs into a short, redacted excerpt. Test, step, job and workflow names and log lines are
 * all text from outside the app, so everything returned as `marked` is inside the untrusted block.
 *
 * The summaries of errors and timings carry numbers only: they name a test by its number in the list of failing tests
 * and add no name or message of their own.
 */
import { createHash } from "node:crypto";

import { GLUED_TOKEN_SHAPE_PATTERNS, isSecretKey, REDACTED } from "@/lib/logging/redaction-patterns";
import { capText, redactText } from "@/lib/playbooks/text";
import { markUntrusted, printableLine } from "@/lib/untrusted-text";

export const MAX_TESTS = 15;
export const MAX_LINES_PER_TEST = 6;
export const MAX_LINE_CHARS = 200;
export const MAX_EXCERPT_CHARS = 4000;
export const ERROR_SUMMARY_CHARS = 1200;
export const TIMING_SUMMARY_CHARS = 900;
export const MAX_ERROR_GROUPS = 8;
export const MAX_TIMED_TESTS = 10;
export const MAX_TIMED_FILES = 3;
/** Longer lines are no runner report: they are not matched, so that no pattern runs over them. */
const MAX_PARSE_LINE_CHARS = 2000;
const WITHHELD = "(name withheld)";

export interface FailedJobInput {
  name: string;
  failedSteps: string[];
  log?: string;
  /** The log was longer than the part of it that was kept. */
  truncated?: boolean;
}

interface TestFailure {
  name: string;
  lines: string[];
}

/** Colour and other terminal sequences, including the two and three byte ones (`ESC ( B`). */
const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[ -/]*[0-~])/g;
const TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const FAIL_LINE = /^\s*FAIL\s+(?:\|[^|]*\|\s+)?(\S.*?\.(?:test|spec)\.[cm]?[jt]sx?(?:\s.*)?)$/;
const END_OF_ERROR = /^\s*(?:⎯|❯ |Test Files\s)/;

/** Cleaned before anything is matched: a control character left in would let a token pass redaction, then vanish. */
function logLines(log: string): string[] {
  return log.split(/\r?\n|\r/).map((line) => printableLine(line.replace(TIMESTAMP, "").replace(ANSI, "")));
}

/** Failing Vitest test identifiers, each with the lines of the error that follows. */
export function parseFailedTests(log: string): TestFailure[] {
  return failedTestsIn(logLines(log));
}

function failedTestsIn(logged: string[]): TestFailure[] {
  const tests: TestFailure[] = [];
  let group: TestFailure[] = [];
  let lines: string[] = [];
  const close = () => {
    for (const test of group) test.lines = lines;
    group = [];
    lines = [];
  };
  for (const line of logged) {
    const failed = FAIL_LINE.exec(line);
    if (failed) {
      if (lines.length) close();
      const test = { name: failed[1].trim(), lines: [] };
      tests.push(test);
      group.push(test);
    } else if (group.length && line.trim()) {
      if (END_OF_ERROR.test(line)) close();
      // Read further than is shown: redaction has to see a whole multi-line secret.
      else if (lines.length < 40) lines.push(line.trimEnd());
    }
  }
  close();
  return tests;
}

/*
 * The default reporter of Vitest 5 without a terminal: a line per file, under it an indented tree of its tests (all of
 * them when the file failed), and totals at the end.
 */
const FILE_LINE = /^ [✓❯×↓] (?:\|[^|]*\| )?(\S+\.(?:test|spec)\.[cm]?[jt]sx?) \(\d+ tests?(?: \|[^)]*)?\)(?: (\d{1,9})ms)?(?: \d+ MB heap used)?$/;
const TREE_LINE = /^ ((?: {2})+)[✓❯×↓] (\S.*)$/;
const SUITE_END = / \(\d+\)$/;
const TEST_SUFFIX = /(?: \((?:retry|repeat) x\d{1,9}\)| \d{1,9} MB heap used)+$/;
const TEST_TIME = / (\d{1,9})ms$/;
const FAILED_TOTAL = /^ *Tests +(\d{1,9}) failed\b/;

interface Timings {
  /** Milliseconds by full test name and by file, the longest seen. */
  tests: Map<string, number>;
  files: Map<string, number>;
}

function keepLongest(times: Map<string, number>, name: string, ms: number): void {
  times.set(name, Math.max(ms, times.get(name) ?? 0));
}

/** Adds one log's timings and returns the runner's own count of failed tests, when the log shows it. */
function readRunnerReport(logged: string[], timings: Timings): number | undefined {
  let path: string[] = [];
  let total: number | undefined;
  for (const raw of logged) {
    const line = raw.length > MAX_PARSE_LINE_CHARS ? "" : raw.trimEnd();
    const file = FILE_LINE.exec(line);
    if (file) {
      path = [file[1]];
      if (file[2]) keepLongest(timings.files, file[1], Number(file[2]));
      continue;
    }
    const node = path.length ? TREE_LINE.exec(line) : null;
    const depth = node ? node[1].length / 2 : 0;
    if (!node || depth > path.length) {
      path = [];
      const failed = FAILED_TOTAL.exec(line);
      if (failed) total = Number(failed[1]);
      continue;
    }
    path.length = depth;
    const text = node[2].replace(TEST_SUFFIX, "");
    const time = TEST_TIME.exec(text);
    if (time) keepLongest(timings.tests, [...path, text.slice(0, time.index)].join(" > "), Number(time[1]));
    else path.push(text.replace(SUITE_END, ""));
  }
  return total;
}

function redact(text: string): string {
  // A token in a log can be glued to other text, so the shapes run again without their word boundary.
  return GLUED_TOKEN_SHAPE_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), redactText(text)).replaceAll(`${REDACTED}${REDACTED}`, REDACTED);
}

/**
 * Stops at the first line that names a secret (its value can be any number of lines further on), redacts what is
 * before it, then cuts.
 */
function safeLines(lines: string[]): string[] {
  const secret = lines.findIndex((line) => isSecretKey(line));
  return redact(lines.slice(0, secret === -1 ? undefined : secret).join("\n"))
    .split("\n")
    .filter(Boolean)
    .slice(0, MAX_LINES_PER_TEST)
    .map((line) => line.slice(0, MAX_LINE_CHARS));
}

function safeName(name: string): string {
  const clean = printableLine(name.replace(ANSI, ""));
  return isSecretKey(clean) ? WITHHELD : redact(clean).slice(0, MAX_LINE_CHARS);
}

export const NOT_RUN_REASON = "GitHub started no steps in the failed jobs.";

/** GitHub's note on a job it did not start, as the project page may show it: cleaned, redacted and capped. */
export function notRunReason(note: string): string {
  const reason = safeName(note).trim();
  return reason && reason !== WITHHELD ? reason : NOT_RUN_REASON;
}

/** A file or suite that failed outside any test is reported as `name [ file ]`. */
const OUTSIDE_TEST = / \[ [^\]]*\.(?:test|spec)\.[cm]?[jt]sx? \]$/;
const fileOf = (name: string) => name.split(" > ")[0].split(" [ ")[0];
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** How much of the log was there to count, and how that compares with the runner's own count. */
function completeness(jobs: FailedJobInput[], reports: Array<{ counted: number; total?: number }>, tests: number, outside: number): string[] {
  const rows = [`Failing tests counted in the log parts read: ${tests}. Failures of a file or suite outside a test: ${outside}.`];
  for (const [index, { counted, total }] of reports.entries()) {
    const own = total === undefined ? "runner's failed total not found" : `runner's failed total ${total}, ${total === counted ? "which matches" : "which DIFFERS"}`;
    rows.push(`Log ${index + 1}: ${count(counted, "failing test")} counted, ${own}.`);
  }
  const cut = jobs.filter((job) => job.log !== undefined && job.truncated).length;
  if (cut) rows.push(`Only the end of ${count(cut, "log")} was read; failures and timings may be missing.`);
  const unread = jobs.filter((job) => job.log === undefined).length;
  if (unread) rows.push(`No log was read for ${count(unread, "failed job")}.`);
  return rows;
}

/** Sizes of the groups of failing tests with the same first error line. The line itself is never written here. */
function errorSummary(tests: TestFailure[], errorOf: (test: TestFailure) => string, listed: TestFailure[]): string[] {
  if (!tests.length) return ["Error groups: no failing test was read."];
  const groups = new Map<string, number>();
  for (const test of tests) groups.set(errorOf(test), (groups.get(errorOf(test)) ?? 0) + 1);
  const sorted = [...groups].sort((a, b) => b[1] - a[1]);
  const rows = [`Error groups (same first error line), ${groups.size} over ${count(tests.length, "failure")}:`];
  for (const [error, size] of sorted.slice(0, MAX_ERROR_GROUPS)) {
    const shownAt = listed.findIndex((test) => errorOf(test) === error);
    // The two fixed keys start with a space, which no line read from a log does after redaction and trimming.
    const what = error.startsWith(" ") ? error.trim() : shownAt === -1 ? "no listed one" : `see test [${shownAt + 1}]`;
    rows.push(`- ${count(size, "failure")}: ${what}`);
  }
  const rest = sorted.slice(MAX_ERROR_GROUPS);
  if (rest.length) rows.push(`${count(rest.length, "more group")} covering ${count(rest.reduce((sum, [, size]) => sum + size, 0), "failure")}.`);
  return rows;
}

/** Durations of listed tests and of their files only. */
function timingSummary(tests: TestFailure[], listed: TestFailure[], timings: Timings): string[] {
  const timed = listed
    .flatMap((test, index) => {
      const ms = timings.tests.get(test.name);
      return ms === undefined ? [] : [{ number: index + 1, ms }];
    })
    .sort((a, b) => b.ms - a.ms)
    .slice(0, MAX_TIMED_TESTS);
  const rows = [timed.length ? `Slowest listed tests: ${timed.map(({ number, ms }) => `[${number}] ${ms} ms`).join(", ")}` : "Listed test durations: not found in the part of the log read."];
  const files = new Set(tests.map((test) => fileOf(test.name)));
  const shown = new Set<string>();
  for (const [index, test] of listed.entries()) {
    const file = fileOf(test.name);
    if (!files.has(file) || shown.has(file) || shown.size >= MAX_TIMED_FILES) continue;
    shown.add(file);
    const ms = timings.files.get(file);
    rows.push(`File of test [${index + 1}], total: ${ms === undefined ? "not found in the part of the log read" : `${ms} ms`}`);
  }
  if (files.size > shown.size) rows.push(`${count(files.size - shown.size, "other failing file")} not timed here.`);
  return rows;
}

/**
 * What failed (raw names, for the key that tells failures apart) and the marked excerpt. A job without failing tests
 * is named by its failed steps; a run without jobs by its workflow.
 */
export function buildCiExcerpt(input: { workflow: string; conclusion: string; jobs: FailedJobInput[] }): { failing: string[]; marked: string } {
  const failures = new Map<string, TestFailure>();
  const parsed = new Map<string, TestFailure>();
  const timings: Timings = { tests: new Map(), files: new Map() };
  const reports: Array<{ counted: number; total?: number }> = [];
  for (const job of input.jobs) {
    const logged = job.log === undefined ? [] : logLines(job.log);
    const tests = failedTestsIn(logged);
    if (job.log !== undefined) {
      const counted = new Set(tests.map((test) => test.name).filter((name) => !OUTSIDE_TEST.test(name))).size;
      reports.push({ counted, total: readRunnerReport(logged, timings) });
    }
    const found = tests.length
      ? tests
      : (job.failedSteps.length ? job.failedSteps : ["(no failed step reported)"]).map((step) => ({ name: `job ${job.name}, step ${step}`, lines: [] }));
    for (const failure of found) {
      if (!failures.has(failure.name)) failures.set(failure.name, failure);
    }
    for (const test of tests) {
      if (!parsed.has(test.name)) parsed.set(test.name, test);
    }
  }
  if (!failures.size) {
    const name = `workflow ${input.workflow}: ${input.conclusion}`;
    failures.set(name, { name, lines: [] });
  }

  // Tests can share one block of lines, so each block is redacted once.
  const redacted = new Map<string[], string[]>();
  const errorLines = (test: TestFailure) => {
    let lines = redacted.get(test.lines);
    if (!lines) redacted.set(test.lines, (lines = safeLines(test.lines)));
    return lines;
  };
  // Grouped on the redacted line only.
  const errorOf = (test: TestFailure) => errorLines(test)[0]?.trim() || (test.lines.length ? " withheld (names a secret)" : " no error read");

  const all = [...failures.values()];
  const tests = [...parsed.values()];
  const outside = tests.filter((test) => OUTSIDE_TEST.test(test.name)).length;
  const blocks: string[][] = [];
  let previous = "";
  for (const [index, failure] of all.slice(0, MAX_TESTS).entries()) {
    // Tests that share one error show it once.
    const lines = errorLines(failure);
    const shown = lines.join("\n");
    blocks.push([`- [${index + 1}] ${safeName(failure.name)}`, ...(shown !== previous ? lines.map((line) => `    ${line}`) : [])]);
    previous = shown;
  }

  const head = [`Workflow: ${safeName(input.workflow)}`, ...completeness(input.jobs, reports, tests.length - outside, outside)];
  const summaries = (listed: TestFailure[]) => [
    ...head,
    capText(errorSummary(tests, errorOf, listed).join("\n"), ERROR_SUMMARY_CHARS, "error summary"),
    capText(timingSummary(tests, listed, timings).join("\n"), TIMING_SUMMARY_CHARS, "timing summary"),
    `Failing (${all.length}):`
  ];
  // A summary may point only at a test that the cap leaves whole. Its length is first taken with every test listed,
  // which is the longest it gets, give or take the slack.
  let used = summaries(all.slice(0, MAX_TESTS)).join("\n").length + 50;
  let whole = 0;
  for (const block of blocks) {
    used += block.join("\n").length + 1;
    if (used > MAX_EXCERPT_CHARS) break;
    whole += 1;
  }
  const rows = [...summaries(all.slice(0, whole)), ...blocks.flat()];
  if (all.length > MAX_TESTS) rows.push(`…and ${all.length - MAX_TESTS} more.`);
  return { failing: [...failures.keys()], marked: markUntrusted(capText(rows.join("\n"), MAX_EXCERPT_CHARS, "CI excerpt")) };
}

/** Tells failures apart without storing their names outside the marked block. */
export function failureKey(branch: string, failing: string[]): string {
  return createHash("sha256").update(JSON.stringify([branch, [...failing].sort()])).digest("hex").slice(0, 16);
}
