import { afterEach, describe, expect, it, vi } from "vitest";

import { buildCiExcerpt, ERROR_SUMMARY_CHARS, failureKey, MAX_EXCERPT_CHARS, parseFailedTests, TIMING_SUMMARY_CHARS } from "@/lib/ci-watch/excerpts";
import { downloadGithubJobLog, fetchGithubJobNotes, fetchGithubRunJobs, fetchGithubWorkflowRuns, isInternalAddress } from "@/lib/github";
import { UNTRUSTED_HEADING, UNTRUSTED_MARKER } from "@/lib/untrusted-text";
import { FakeGithub, LOG_HOST, publicHost, SIGNATURE, vitestLog, vitestReport } from "./ci-watch-fake";

const TOKEN = `ghp_${"Z9".repeat(18)}`;
const repo = { accessToken: "stored-access-value", owner: "acme", name: "app" };

afterEach(() => {
  vi.unstubAllGlobals();
});

function fake(): FakeGithub {
  const github = new FakeGithub().install();
  github.logs.set(7, "line one\nline two\n");
  return github;
}

const download = (extra: Partial<Parameters<typeof downloadGithubJobLog>[0]> = {}) =>
  downloadGithubJobLog({ ...repo, jobId: 7, maxBytes: 10_000, tailBytes: 5_000, resolveHost: publicHost, ...extra });

function redirectTo(github: FakeGithub, location: string): void {
  github.override = (url) => (url.pathname.endsWith("/logs") ? new Response(null, { status: 302, headers: { location } }) : undefined);
}

describe("job log download", () => {
  it("follows the redirect with GET and without the token", async () => {
    const github = fake();
    await expect(download()).resolves.toMatchObject({ ok: true, text: "line one\nline two\n" });
    expect(github.requests.map((request) => request.method)).toEqual(["GET", "GET"]);
    expect(github.requests[0]).toMatchObject({ authorization: "Bearer stored-access-value", redirect: "manual" });
    expect(new URL(github.requests[1].url).hostname).toBe(LOG_HOST);
    expect(github.requests[1]).toMatchObject({ authorization: undefined, redirect: "error" });
  });

  it.each([
    `http://${LOG_HOST}/7`,
    `https://${LOG_HOST}:8443/7`,
    `https://user@${LOG_HOST}/7`,
    "https://evil.example.com/7",
    "https://attacker.blob.core.windows.net/7",
    `https://${LOG_HOST}.evil.example.com/7`,
    "https://actions.githubusercontent.com.evil.example/7",
    "https://127.0.0.1/7",
    "https://169.254.169.254/latest",
    "https://[::1]/7",
    "not a url",
    ""
  ])("refuses a redirect to %j", async (location) => {
    const github = fake();
    redirectTo(github, location);
    await expect(download()).resolves.toMatchObject({ ok: false });
    expect(github.requests).toHaveLength(1);
  });

  it.each(["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "garbage"])(
    "refuses an allowed host that resolves to %s",
    async (address) => {
      const github = fake();
      expect(isInternalAddress(address)).toBe(true);
      await expect(download({ resolveHost: async () => ["20.60.1.2", address] })).resolves.toMatchObject({ ok: false });
      expect(github.requests).toHaveLength(1);
    }
  );

  it("keeps only the tail, from the first whole line, and treats a log over the limit as unreadable", async () => {
    const github = fake();
    github.logs.set(7, `${"x".repeat(100)}\nsecond\nthird\n`);
    await expect(download({ tailBytes: 20 })).resolves.toMatchObject({ ok: true, text: "second\nthird\n" });
    await expect(download({ maxBytes: 50 })).resolves.toMatchObject({ ok: false });
  });

  it("never puts the signed address in a reason", async () => {
    const github = fake();
    github.override = (url) => {
      if (url.hostname === LOG_HOST) throw new Error(`fetch failed: ${url.href}`);
      return undefined;
    };
    const result = await download();
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain(SIGNATURE);
  });

  it.each([403, 429])("reports status %i as a rate limit on every read", async (status) => {
    const github = fake();
    github.override = () => new Response("{}", { status });
    for (const result of [await download(), await fetchGithubRunJobs({ ...repo, runId: 1 }), await fetchGithubWorkflowRuns({ ...repo, branch: "main" })]) {
      expect(result).toMatchObject({ ok: false, rateLimited: true });
    }
  });
});

const thrown = (props: Record<string, unknown>) => Object.assign(new Error("thrown text"), props);

/** Answers the log request by throwing, as a failed fetch does. */
function throwOnLogs(github: FakeGithub, error: unknown): void {
  github.override = (url) => {
    if (url.pathname.endsWith("/logs")) throw error;
    return undefined;
  };
}

type Download = Awaited<ReturnType<typeof downloadGithubJobLog>>;
const failure = (result: Download) => {
  if (result.ok) throw new Error("expected a failed download");
  return result;
};

/** A failed download carries no error object, message or stack, and neither the signed address nor the token. */
function expectLabelOnly(result: Download): void {
  for (const key of ["error", "message", "stack"]) expect(result).not.toHaveProperty(key);
  expect(JSON.stringify(result)).not.toContain(SIGNATURE);
  expect(JSON.stringify(result)).not.toContain(repo.accessToken);
  expect(JSON.stringify(result)).not.toContain("thrown text");
}

describe("job log failure labels", () => {
  it("names the status of a refused log address", async () => {
    const github = fake();
    github.override = () => new Response("{}", { status: 404 });
    const result = await download();
    expect(result).toEqual({ ok: false, reason: "GitHub responded with status 404.", errorName: "LogAddressStatus", errorCode: "404" });
    expectLabelOnly(result);
  });

  it("names a refused redirect", async () => {
    const github = fake();
    redirectTo(github, `https://evil.example.com/7?sig=${SIGNATURE}`);
    const result = await download();
    expect(result).toEqual({ ok: false, reason: "The log redirect does not point to an allowed GitHub host.", errorName: "LogRedirectRefused" });
    expectLabelOnly(result);
  });

  it("refuses the redirect when the host lookup throws, names the error and requests nothing more", async () => {
    const github = fake();
    const result = await download({
      resolveHost: async () => {
        throw Object.assign(new Error(`thrown text ${SIGNATURE} ${repo.accessToken}`), { code: "ENOTFOUND" });
      }
    });
    expect(result).toEqual({ ok: false, reason: "The log redirect does not point to an allowed GitHub host.", errorName: "Error", errorCode: "ENOTFOUND" });
    expectLabelOnly(result);
    expect(github.requests).toHaveLength(1);
    expect(github.requests.some((request) => request.url.includes(SIGNATURE))).toBe(false);
  });

  it("names the status of a refused download", async () => {
    const github = fake();
    github.override = (url) => (url.hostname === LOG_HOST ? new Response("no", { status: 500 }) : undefined);
    const result = await download();
    expect(result).toEqual({ ok: false, reason: "The log download responded with status 500.", errorName: "LogDownloadStatus", errorCode: "500" });
    expectLabelOnly(result);
  });

  it.each(["over the limit", "without a body"])("names a log %s", async (which) => {
    const github = fake();
    if (which === "without a body") github.override = (url) => (url.hostname === LOG_HOST ? new Response(null) : undefined);
    const result = await download(which === "over the limit" ? { maxBytes: 5 } : {});
    expect(result).toEqual({ ok: false, reason: "The log is empty or over the size limit.", errorName: "LogUnusable" });
    expectLabelOnly(result);
  });

  it.each([
    ["a failed fetch with its cause's code", Object.assign(new TypeError(`thrown text ${SIGNATURE} ${repo.accessToken}`), { cause: { code: "ECONNRESET" } }), "TypeError", "ECONNRESET"],
    ["a timeout with its numeric code", new DOMException("thrown text", "TimeoutError"), "TimeoutError", "23"]
  ])("names %s", async (_name, error, errorName, errorCode) => {
    const github = fake();
    throwOnLogs(github, error);
    const result = await download();
    expect(result).toEqual({ ok: false, reason: "The log download failed.", errorName, errorCode });
    expectLabelOnly(result);
  });

  it.each(["name", "code", "cause"])("never throws for an error whose %s cannot be read", async (key) => {
    const hostile = Object.defineProperty({}, key, {
      get: () => {
        throw new Error(`thrown text ${SIGNATURE}`);
      }
    });
    const github = fake();
    throwOnLogs(github, hostile);
    await expect(download()).resolves.toStrictEqual({ ok: false, reason: "The log download failed.", errorName: "UnknownError" });
    github.override = () => undefined;
    await expect(
      download({
        resolveHost: async () => {
          throw hostile;
        }
      })
    ).resolves.toStrictEqual({ ok: false, reason: "The log redirect does not point to an allowed GitHub host.", errorName: "UnknownError" });
  });

  it.each<[string, unknown]>([
    ["a newline inside", "ab\ncd"],
    ["a trailing newline", "abcd\n"],
    ["a space", "ab cd"],
    ["a Bearer prefix", "Bearer abcd"],
    ["a Kelvin sign", "ab\u212Acd"],
    ["a Cyrillic letter", "ab\u0430cd"],
    ["an ANSI escape", "\u001b[31mabcd"],
    ["40 characters", "a".repeat(40)],
    ["41 characters", "a".repeat(41)],
    ["nothing", ""],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["an object that reads as allowed text", { toString: () => "allowed" }]
  ])("drops a name or code with %s", async (_name, value) => {
    const github = fake();
    for (const [props, expected] of [
      [{ name: value }, { errorName: "UnknownError" }],
      [{ code: value }, { errorName: "Error" }],
      [{ cause: { code: value } }, { errorName: "Error" }]
    ]) {
      throwOnLogs(github, thrown(props));
      // toStrictEqual: a dropped code is left out, not set to undefined.
      expect(failure(await download())).toStrictEqual({ ok: false, reason: "The log download failed.", ...expected });
    }
  });

  it.each<[string, unknown, string]>([
    ["39 characters", "a".repeat(39), "a".repeat(39)],
    ["a positive number", 5, "5"],
    ["a negative number", -1, "-1"]
  ])("keeps a name or code of %s", async (_name, value, text) => {
    const github = fake();
    for (const [props, expected] of [
      [{ name: value }, { errorName: text }],
      [{ code: value }, { errorName: "Error", errorCode: text }],
      [{ cause: { code: value } }, { errorName: "Error", errorCode: text }]
    ] as const) {
      throwOnLogs(github, thrown(props));
      expect(failure(await download())).toStrictEqual({ ok: false, reason: "The log download failed.", ...expected });
    }
  });
});

describe("job list and notes", () => {
  it("counts each job's steps, only when GitHub sends them", async () => {
    const github = fake();
    github.jobs.set(1, [
      { id: 1, name: "a", conclusion: "failure", steps: [] },
      { id: 2, name: "b", conclusion: "failure" }
    ]);
    const result = await fetchGithubRunJobs({ ...repo, runId: 1 });
    expect(result).toMatchObject({ ok: true, complete: true });
    expect(result.ok && result.jobs.map((job) => job.stepCount)).toEqual([0, undefined]);
  });

  it.each([
    [{ total_count: 2 }, 1, false],
    [{ total_count: 1 }, 1, true],
    [{}, 50, false],
    [{}, 49, true]
  ])("says whether the list is complete (%j, %i jobs)", async (extra, count, complete) => {
    const github = fake();
    github.override = () => Response.json({ ...extra, jobs: Array.from({ length: count }, (_, id) => ({ id })) });
    await expect(fetchGithubRunJobs({ ...repo, runId: 1 })).resolves.toMatchObject({ ok: true, complete });
  });

  it("reads a job's notes with GET, from an address built from the number, and never throws or reports a rate limit", async () => {
    const github = fake();
    github.annotations.set(5, ["note"]);
    await expect(fetchGithubJobNotes({ ...repo, jobId: 5 })).resolves.toEqual(["note"]);
    expect(github.requests[0]).toMatchObject({ method: "GET", redirect: "error", url: "https://api.github.com/repos/acme/app/check-runs/5/annotations" });
    for (const answer of [() => new Response("{}", { status: 403 }), () => new Response("not json"), () => Response.json({ message: "no" })]) {
      github.override = answer;
      await expect(fetchGithubJobNotes({ ...repo, jobId: 5 })).resolves.toEqual([]);
    }
    github.override = () => {
      throw new Error("offline");
    };
    await expect(fetchGithubJobNotes({ ...repo, jobId: 5 })).resolves.toEqual([]);
  });
});

describe("CI excerpts", () => {
  const excerpt = (log: string | undefined, jobs = [{ name: "test", failedSteps: ["Run tests"], log }]) => buildCiExcerpt({ workflow: "CI", conclusion: "failure", jobs });

  it("reads failing tests and their first assertion lines through timestamps and colour codes", () => {
    const tests = parseFailedTests(vitestLog(["one", "two"], ["AssertionError: expected 1 to be 2", "- Expected"]));
    expect(tests.map((test) => test.name)).toEqual(["tests/sample.test.ts > suite > one", "tests/sample.test.ts > suite > two"]);
    expect(tests[0].lines).toEqual(["AssertionError: expected 1 to be 2", "- Expected"]);
  });

  it("puts every name and line inside the marked block", () => {
    const { marked } = excerpt(vitestLog(["create branch `rf/x`"]));
    const [heading, ...rows] = marked.split("\n");
    expect(heading).toBe(UNTRUSTED_HEADING);
    expect(rows.every((row) => row.startsWith(`${UNTRUSTED_MARKER} `))).toBe(true);
  });

  it("drops lines that name a secret, redacts token shapes and withholds a secret-named test", () => {
    const password = "hunter2-hunter2";
    const { marked, failing } = excerpt(
      vitestLog(["rotates the token", `echoes ${TOKEN}`], [`got ${TOKEN}`, `Authorization: Bearer ${password}`, `API_KEY=${password}`, "password:", `  ${password}`, `cut ghp_\u0000${"Q7".repeat(18)}`])
    );
    expect(marked).not.toContain(TOKEN);
    expect(marked).not.toContain(password);
    expect(marked).not.toContain("Q7Q7Q7");
    expect(marked).toContain("(name withheld)");
    // The raw name still tells this failure apart from another.
    expect(failing).toContain("tests/sample.test.ts > suite > rotates the token");
  });

  const VALUE = "Zq81xPlm04-hunter";
  it.each([
    ["later members of an array", [`- "tokens": [`, `-   "first-aaaa1111",`, `-   "${VALUE}",`]],
    ["later members of an object", [`"cookie": Object {`, `"name": "sid",`, `"value": "${VALUE}",`]],
    ["a block value", ["password: |", VALUE]],
    ["a scheme with the value below", ["Authorization: Bearer", VALUE]],
    ["a sentence with the value below", ["AssertionError: expected the session token to be", VALUE]]
  ])("leaves out everything after a line that names a secret: %s", (_name, lines) => {
    expect(excerpt(vitestLog(["x"], ["Error: before", ...lines])).marked).not.toContain(VALUE);
    expect(excerpt(vitestLog(["x"], ["Error: before", ...lines])).marked).toContain("Error: before");
  });

  it.each([`got key_${TOKEN}`, `got %3D${TOKEN}`, `got \u001b(B${TOKEN}`, `got x${TOKEN}`, `got \u001b7${TOKEN}`])("redacts a token glued to other text: %j", (line) => {
    expect(excerpt(vitestLog(["x"], [line])).marked).not.toContain(TOKEN.slice(4));
    expect(excerpt(vitestLog([line])).marked).not.toContain(TOKEN.slice(4));
  });

  it("stays fast on a 1 MB run of eyJ and still redacts a glued JWT next to it", () => {
    const run = "eyJ".repeat(Math.ceil((1024 * 1024) / 3));
    const jwt = "eyJabcdefgh.ijklmnop12.qrstuvwx34";
    const log = [` FAIL  tests/a.test.ts > reads x${jwt} ${run}`, `got x${jwt}`, run].join("\n");
    const started = performance.now();
    const { marked } = excerpt(log);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(marked).toContain("got x[REDACTED]");
    expect(marked).toContain("reads x[REDACTED]");
    expect(marked).not.toContain(jwt);
  });

  it("caps tests, lines, line length and the whole excerpt", () => {
    const names = Array.from({ length: 80 }, (_, index) => `case ${index} ${"n".repeat(400)}`);
    const { marked, failing } = excerpt(vitestLog(names, Array.from({ length: 60 }, (_, index) => `line ${index} ${"y".repeat(400)}`)));
    expect(failing).toHaveLength(80);
    expect(marked.length).toBeLessThan(MAX_EXCERPT_CHARS * 1.6);
    expect(marked.split("\n").every((row) => row.length <= 260)).toBe(true);
    expect(marked).not.toContain("line 6 ");
  });

  it("names the failed step when no test failed, and the workflow when no job did", () => {
    expect(excerpt("docker build failed", [{ name: "docker-build-and-test", failedSteps: ["Build image"], log: "boom" }]).failing).toEqual(["job docker-build-and-test, step Build image"]);
    expect(excerpt(undefined, []).failing).toEqual(["workflow CI: failure"]);
  });

  it("keys a failure by branch and failing set, whatever the order", () => {
    expect(failureKey("main", ["a", "b"])).toBe(failureKey("main", ["b", "a"]));
    expect(failureKey("main", ["a"])).not.toBe(failureKey("rf/integration", ["a"]));
    expect(failureKey("main", ["a"])).not.toBe(failureKey("main", ["b"]));
  });
});

describe("CI excerpt summaries (numbers only)", () => {
  const excerpt = (log: string | undefined, extra: { truncated?: boolean } = {}) =>
    buildCiExcerpt({ workflow: "CI", conclusion: "failure", jobs: [{ name: "test", failedSteps: ["Run tests"], log, ...extra }] }).marked;
  /** The summaries, without the list of failing tests that follows them. */
  const summaryOf = (marked: string) => marked.slice(0, marked.indexOf(`${UNTRUSTED_MARKER} Failing (`));
  const named = (prefix: string, total: number, error: string[], ms?: number) => Array.from({ length: total }, (_, index) => ({ name: `${prefix} ${index}`, ms, error }));

  it("counts every failing test by error, also past the listed ones, without writing a message", () => {
    const marked = excerpt(
      vitestReport([
        { file: "tests/a.test.ts", tests: [...named("first", 16, ["Error: alpha-message"]), ...named("later", 10, ["Error: beta-message"])] },
        { file: "tests/b.test.ts", tests: [...named("last", 5, ["Error: gamma-message"]), ...named("quiet", 2, [])] }
      ])
    );
    const summary = summaryOf(marked);
    expect(summary).toContain("Failing tests counted in the log parts read: 33.");
    expect(summary).toContain("runner's failed total 33, which matches.");
    expect(summary).toContain("4 over 33 failures");
    expect(summary).toContain("- 16 failures: see test [1]");
    expect(summary).toContain("- 10 failures: no listed one");
    expect(summary).toContain("- 5 failures: no listed one");
    expect(summary).toContain("- 2 failures: no error read");
    expect(marked).not.toContain("beta-message");
    expect(marked).not.toContain("gamma-message");
    expect(marked).not.toContain("later 0");
    expect(summary).not.toContain("alpha-message");
  });

  it("gives durations for listed tests and their files only, slowest first, with no other name", () => {
    const tests = [{ name: "quick fail", ms: 5 }, { name: "slow fail", ms: 61_000 }, { name: "slow pass name", ms: 99_999, passed: true }];
    const marked = excerpt(vitestReport([{ file: "tests/a.test.ts", ms: 160_000, tests }]));
    expect(marked).toContain("Slowest listed tests: [2] 61000 ms, [1] 5 ms");
    expect(marked).toContain("File of test [1], total: 160000 ms");
    expect(marked).not.toContain("slow pass name");
    expect(marked).not.toContain("99999");
  });

  it("gives no duration and no file total for a failure past the listed ones", () => {
    const marked = excerpt(
      vitestReport([
        { file: "tests/a.test.ts", ms: 100, tests: named("first", 15, ["Error: x"], 7) },
        { file: "tests/b.test.ts", ms: 77_777, tests: named("unlisted", 1, ["Error: x"], 66_666) }
      ])
    );
    expect(marked).not.toContain("66666");
    expect(marked).not.toContain("77777");
    expect(marked).toContain("1 other failing file not timed here.");
  });

  it("limits the timed tests and files and counts the other files", () => {
    const files = Array.from({ length: 5 }, (_, file) => ({ file: `tests/f${file}.test.ts`, ms: 10 + file, tests: named(`case ${file}`, 3, ["Error: x"], 7) }));
    const marked = excerpt(vitestReport(files));
    expect(marked.match(/\[\d+\] 7 ms/g)).toHaveLength(10);
    expect(marked.match(/File of test \[\d+\], total/g)).toHaveLength(3);
    expect(marked).toContain("2 other failing files not timed here.");
  });

  it("times no file for a listed entry that is a failed step, not a test", () => {
    const marked = buildCiExcerpt({
      workflow: "CI",
      conclusion: "failure",
      jobs: [
        { name: "build", failedSteps: ["Build image"] },
        { name: "test", failedSteps: [], log: vitestReport([{ file: "tests/a.test.ts", ms: 30, tests: [{ name: "one", ms: 3 }] }]) }
      ]
    }).marked;
    expect(marked).toContain("File of test [2], total: 30 ms");
    expect(marked).not.toContain("File of test [1]");
    expect(marked).not.toContain("other failing file");
  });

  it("never writes a secret from an error or a name past the listed tests", () => {
    const secret = `ghp_${"Q4".repeat(18)}`;
    const password = "Zq81xPlm04-hunter";
    const marked = excerpt(
      vitestReport([
        {
          file: "tests/a.test.ts",
          tests: [...named("first", 15, ["Error: plain"]), { name: `late ${secret}`, ms: 900, error: [`Error: got ${secret}`, "password:", `  ${password}`] }, { name: "named", error: [`password is ${password}`] }, { name: `slow ${secret}`, ms: 9000, passed: true }]
        }
      ])
    );
    expect(marked).not.toContain("Q4Q4");
    expect(marked).not.toContain(password);
    expect(marked).toContain("- 1 failure: withheld (names a secret)");
  });

  it("caps the groups, keeps the summaries small and keeps the list", () => {
    const tests = Array.from({ length: 200 }, (_, index) => ({ name: `case ${index} ${"n".repeat(400)}`, ms: 123_456_789, error: [`Error: message ${index} ${"m".repeat(400)}`] }));
    const marked = excerpt(vitestReport([{ file: "tests/a.test.ts", ms: 123_456_789, tests }]));
    const summary = summaryOf(marked);
    expect(summary).toContain("192 more groups covering 192 failures.");
    expect(summary.length).toBeLessThan(ERROR_SUMMARY_CHARS + TIMING_SUMMARY_CHARS);
    expect(marked).toContain(`${UNTRUSTED_MARKER} - [5] tests/a.test.ts > suite > case 4 `);
    expect(marked.length).toBeLessThan(MAX_EXCERPT_CHARS * 1.6);
  });

  it("points only at tests that the cap leaves whole", () => {
    const tests = Array.from({ length: 15 }, (_, index) => ({ name: `case ${index} ${"n".repeat(400)}`, ms: 100 + index, error: [`Error: ${index} ${"m".repeat(190)}`, ..."abcde".split("").map((c) => c.repeat(200))] }));
    const marked = excerpt(vitestReport([{ file: "tests/a.test.ts", tests }]));
    const numbers = [...summaryOf(marked).matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
    expect(numbers.length).toBeGreaterThan(0);
    expect(marked).toContain("CI excerpt truncated");
    for (const number of numbers) {
      // The next test's row is there too, so this one's block was not cut.
      expect(marked).toContain(`- [${number + 1}] tests/a.test.ts`);
    }
  });

  it("says what is missing: timings, a total, a whole log, a job's log", () => {
    const bare = excerpt(" FAIL  tests/a.test.ts > one\nError: x", { truncated: true });
    expect(bare).toContain("Listed test durations: not found in the part of the log read.");
    expect(bare).toContain("File of test [1], total: not found in the part of the log read");
    expect(bare).toContain("runner's failed total not found.");
    expect(bare).toContain("Only the end of 1 log was read");
    expect(excerpt(" FAIL  tests/a.test.ts > one\n      Tests  7 failed (7)")).toContain("runner's failed total 7, which DIFFERS.");
    expect(excerpt(undefined)).toContain("No log was read for 1 failed job.");
    expect(excerpt(undefined)).toContain("Error groups: no failing test was read.");
  });

  it("counts a failure outside a test apart from the runner's total", () => {
    const marked = excerpt(" FAIL  tests/c.test.ts [ tests/c.test.ts ]\nError: hook broke");
    expect(marked).toContain("Failing tests counted in the log parts read: 0. Failures of a file or suite outside a test: 1.");
  });

  it("leaves failing names alone and marks every line", () => {
    const run = (ms: number, error: string) => buildCiExcerpt({ workflow: "CI", conclusion: "failure", jobs: [{ name: "t", failedSteps: [], log: vitestReport([{ file: "tests/a.test.ts", ms, tests: [{ name: "one", ms, error: [error] }] }]) }] });
    expect(run(1, "Error: a").failing).toEqual(run(999, "Error: b").failing);
    const [, ...rows] = run(1, "Error: a").marked.split("\n");
    expect(rows.every((row) => row.startsWith(`${UNTRUSTED_MARKER} `))).toBe(true);
  });

  it.each([
    ["spaces", ` ${"  ".repeat(200_000)}x`],
    ["repeated suffixes", `     × a${" (retry x1)".repeat(50_000)}z`],
    ["a long file name", ` ❯ ${"a.test.ts".repeat(50_000)} (1 test`],
    ["many tree lines", Array.from({ length: 20_000 }, () => `     × a${" (retry x1)".repeat(20)} 1msz`).join("\n")]
  ])("stays fast on hostile timing lines: %s", (_name, hostile) => {
    const started = performance.now();
    excerpt(` ❯ tests/a.test.ts (1 test) 5ms\n${hostile}\n${vitestLog(["one"])}`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
