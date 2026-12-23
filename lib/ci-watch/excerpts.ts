/**
 * Turns the logs of failed CI jobs into a short, redacted excerpt. Test, step, job and workflow names and log lines are
 * all text from outside the app, so everything returned as `marked` is inside the untrusted block.
 */
import { createHash } from "node:crypto";

import { GLUED_TOKEN_SHAPE_PATTERNS, isSecretKey, REDACTED } from "@/lib/logging/redaction-patterns";
import { capText, redactText } from "@/lib/playbooks/text";
import { markUntrusted, printableLine } from "@/lib/untrusted-text";

export const MAX_TESTS = 15;
export const MAX_LINES_PER_TEST = 6;
export const MAX_LINE_CHARS = 200;
export const MAX_EXCERPT_CHARS = 4000;
const WITHHELD = "(name withheld)";

export interface FailedJobInput {
  name: string;
  failedSteps: string[];
  log?: string;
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
  const tests: TestFailure[] = [];
  let group: TestFailure[] = [];
  let lines: string[] = [];
  const close = () => {
    for (const test of group) test.lines = lines;
    group = [];
    lines = [];
  };
  for (const line of logLines(log)) {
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

/**
 * What failed (raw names, for the key that tells failures apart) and the marked excerpt. A job without failing tests
 * is named by its failed steps; a run without jobs by its workflow.
 */
export function buildCiExcerpt(input: { workflow: string; conclusion: string; jobs: FailedJobInput[] }): { failing: string[]; marked: string } {
  const failures = new Map<string, TestFailure>();
  for (const job of input.jobs) {
    const tests = job.log ? parseFailedTests(job.log) : [];
    const found = tests.length
      ? tests
      : (job.failedSteps.length ? job.failedSteps : ["(no failed step reported)"]).map((step) => ({ name: `job ${job.name}, step ${step}`, lines: [] }));
    for (const failure of found) {
      if (!failures.has(failure.name)) failures.set(failure.name, failure);
    }
  }
  if (!failures.size) {
    const name = `workflow ${input.workflow}: ${input.conclusion}`;
    failures.set(name, { name, lines: [] });
  }

  const all = [...failures.values()];
  const rows = [`Workflow: ${safeName(input.workflow)}`, `Failing (${all.length}):`];
  let previous = "";
  for (const failure of all.slice(0, MAX_TESTS)) {
    rows.push(`- ${safeName(failure.name)}`);
    // Tests that share one error show it once.
    const lines = safeLines(failure.lines);
    const shown = lines.join("\n");
    if (shown !== previous) rows.push(...lines.map((line) => `    ${line}`));
    previous = shown;
  }
  if (all.length > MAX_TESTS) rows.push(`…and ${all.length - MAX_TESTS} more.`);
  return { failing: [...failures.keys()], marked: markUntrusted(capText(rows.join("\n"), MAX_EXCERPT_CHARS, "CI excerpt")) };
}

/** Tells failures apart without storing their names outside the marked block. */
export function failureKey(branch: string, failing: string[]): string {
  return createHash("sha256").update(JSON.stringify([branch, [...failing].sort()])).digest("hex").slice(0, 16);
}
