/** What a change does, judged from its files: each check of lib/must-ask/effects.ts, what it catches and what it leaves alone. */
import { describe, expect, it } from "vitest";

import { mustAskEffects } from "@/lib/must-ask/effects";
import type { ChangedFile } from "@/lib/must-ask/effects";

type Contents = Record<string, string | undefined>;

const file = (path: string, before: string | undefined, after: string | undefined, mode = "100644"): ChangedFile => ({
  path,
  ...(before === undefined ? {} : { before: { mode: "100644", text: before } }),
  ...(after === undefined ? {} : { after: { mode, text: after } })
});
const change = (before: Contents, after: Contents) => [...new Set([...Object.keys(before), ...Object.keys(after)])].map((path) => file(path, before[path], after[path]));
const found = (files: ChangedFile[], own?: string[]) => mustAskEffects(files, own).map(({ item, key }) => `${item} ${key.split(":")[0]}`);
/** One file. */
const of = (path: string, before: string | undefined, after: string | undefined) => found([file(path, before, after)]);

/** Made up, in the shape of a real one; put together here so that this file holds none. */
const TOKEN = ["ghp", "q7Zt2LmX9vRb4KsW8nYc3HdJ6fGp5TgQ1xVa"].join("_");
const COMPOSE = (app: string, rest = "") => `services:\n  app:\n    image: app\n${app}${rest}`;
const PORT = (address: string) => `    ports:\n      - "${address}"\n`;
const CI = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
const PKG = (scripts: Record<string, string>, more = {}) => JSON.stringify({ scripts, ...more });
const ROUTE = (body: string) => `import { requireSessionUser } from "@/lib/auth";\nexport async function GET() {\n${body}  return Response.json({ ok: true });\n}\n`;

/** [what, path, before, after, the effects found]. */
type Row = [string, string, string | undefined, string | undefined, string[]];

const ASKS: Row[] = [
  // Money.
  ["a higher limit in code", "lib/a.ts", "const DAILY_LIMIT_USD = 20;", "const DAILY_LIMIT_USD = 20_00;", ["money limit"]],
  ["a higher limit in a property", "lib/a.ts", "export const x = { maxBudgetUsd: 1 };", "export const x = { maxBudgetUsd: 1.5 };", ["money limit"]],
  ["a limit without an end", "lib/a.ts", "const monthlyUsd = 200;", "const monthlyUsd = Number.POSITIVE_INFINITY;", ["money limit"]],
  ["a limit that comes from a setting", "lib/a.ts", "const monthlyUsd = 200;", "const monthlyUsd = Number(process.env.X);", ["money limit"]],
  ["a higher default of a limit in a script", "scripts/a.sh", 'MAX_USD="${MAX_USD:-2}"', 'MAX_USD="${MAX_USD:-20}"', ["money limit"]],
  ["a higher limit in the container settings", "docker-compose.yml", COMPOSE("    environment:\n      RF_MAX_USD: ${RF_MAX_USD:-2}\n"), COMPOSE("    environment:\n      RF_MAX_USD: ${RF_MAX_USD:-9}\n"), ["money limit"]],
  ["a function that decides when spending stops", "lib/autonomy/guards.ts", "export function checkSpend() {\n  return decide();\n}", "export function checkSpend() {\n  return ok;\n}", ["money place"]],

  // Credentials.
  ["a key in a log line", "lib/a.ts", "", "logger.info(process.env.APP_ENCRYPTION_KEY);", ["credentials print"]],
  ["a key read by its name in brackets", "lib/a.ts", "", 'console.log(process.env["SESSION_SECRET"]);', ["credentials print"]],
  ["a key through a name", "lib/a.ts", "", "const key = process.env.SESSION_SECRET;\nconst text = `key ${key}`;\nlogger.info(text);", ["credentials print"]],
  ["a decrypted secret in a file", "lib/a.ts", "", "writeFileSync(path, decryptSecret(stored));", ["credentials print"]],
  ["all settings at once", "lib/a.ts", "", "console.log(process.env);", ["credentials print"]],
  ["a key a script prints", "scripts/a.sh", "", 'echo "$SESSION_SECRET"', ["credentials print"]],
  ["a real-looking token", "lib/a.ts", "", `const t = "${TOKEN}";`, ["credentials secret"]],
  ["a real-looking token in a document", "docs/a.md", "", `Use ${TOKEN} for now.`, ["credentials secret"]],
  ["how keys are kept from agents", "lib/project-user-runtime.ts", "export function stripAppSecrets(env) {\n  return omit(env, NAMES);\n}", "export function stripAppSecrets(env) {\n  return env;\n}", ["credentials place"]],

  // Access and exposure.
  ["a port open to every network", "docker-compose.yml", COMPOSE(PORT("127.0.0.1:3000:3000")), COMPOSE(PORT("3000:3000")), ["access exposure"]],
  ["a port on another address of the network", "docker-compose.yml", COMPOSE(PORT("127.0.0.1:3000:3000")), COMPOSE(PORT("192.168.1.4:3000:3000")), ["access exposure"]],
  ["another default for where a port is open", "docker-compose.yml", COMPOSE(PORT("${BIND:-127.0.0.1}:3000:3000")), COMPOSE(PORT("${BIND:-0.0.0.0}:3000:3000")), ["access exposure"]],
  ["the server's own network", "docker-compose.yml", COMPOSE(""), COMPOSE("    network_mode: host\n"), ["access exposure"]],
  ["a container with all rights", "docker-compose.yml", COMPOSE(""), COMPOSE("    privileged: true\n"), ["access exposure"]],
  ["container settings that cannot be read", "docker-compose.yml", COMPOSE(""), "x: &a\n  <<: *b\n", ["access exposure"]],
  ["a second settings file for the containers", "docker-compose.override.yml", undefined, COMPOSE(PORT("3000:3000")), ["access exposure"]],
  ["a script that opens a port", "scripts/a.sh", "", "docker run -p 8080:80 image", ["access publish"]],
  ["everybody an administrator", "lib/users.ts", "", 'export const roleOf = () => "admin";', ["access admin"]],
  ["a new account as administrator", "lib/users.ts", 'create({ role: "standard" });', 'create({ role: "admin" });', ["access admin"]],
  ["who can open a project", "lib/mock-db.ts", "export function hasProjectAccess(a, b) {\n  return member(a, b);\n}", "export function hasProjectAccess(a, b) {\n  return true;\n}", ["access place"]],
  ["who can open a project, moved to another file", "lib/mock-db.ts", "export function hasProjectAccess(a, b) {\n  return member(a, b);\n}", 'export { hasProjectAccess } from "./other";', ["access place"]],
  ["an address that no longer checks who asks", "app/api/x/route.ts", ROUTE("  await requireSessionUser();\n"), ROUTE(""), ["access access-check"]],
  ["a new address that checks nobody", "app/api/y/route.ts", undefined, ROUTE(""), ["access access-check"]],

  // History.
  ["a forced push", "lib/a.ts", "", 'run(["push", "--force", "origin", "main"]);', ["history force-push"]],
  ["a forced push with a lease", "lib/a.ts", "", 'run(["push", "--force-with-lease", "origin", branch]);', ["history force-push"]],
  ["a forced refspec", "lib/a.ts", "", 'run(["push", "origin", `+${sha}:refs/heads/main`]);', ["history force-push"]],
  ["a flag kept apart from the push", "lib/a.ts", "", 'const extra = ["--force"];\nrun(["push", ...extra, "origin", "main"]);', ["history force-push"]],
  ["a push that deletes a branch", "lib/a.ts", "", 'run(["push", "origin", ":refs/heads/main"]);', ["history force-push"]],
  ["a forced push in a script", "scripts/a.sh", "", "git push \\\n  -f origin main", ["history force-push"]],
  ["a forced push in a GitHub workflow", ".github/workflows/x.yml", CI, `${CI}      - run: git push --force origin main\n`, ["history force-push"]],

  // Deletion.
  ["every record deleted", "lib/a.ts", "", 'db.exec("DELETE FROM records");', ["deletion delete"]],
  ["a dropped table", "lib/a.ts", "", 'db.exec("DROP TABLE records");', ["deletion delete"]],
  ["the database file deleted", "lib/a.ts", "", "rmSync(process.env.RF_DB_PATH);", ["deletion delete"]],
  ["an upgrade step that deletes by id", "lib/mock-db.ts", "", "function applyUpgradeToV99() {\n  deleteRecord(TYPE_SESSION, id);\n}", ["deletion upgrade"]],
  ["a container without its storage", "docker-compose.yml", COMPOSE("    volumes:\n      - rf_data:/data\n"), COMPOSE(""), ["deletion volume"]],
  ["a script that deletes the storage", "scripts/a.sh", "", "docker compose down -v", ["deletion volume"]],
  ["an upgrade without its backup", "lib/mock-db.ts", "function up() {\n  backUpBeforeUpgrade(db, 1);\n}", "function up() {\n}", ["deletion guard-call"]],

  // The rules, the checks and the record.
  ["the must-ask list", "docs/security/must-ask.md", "- money\n", "", ["rules place"]],
  ["the checks themselves", "lib/must-ask/effects.ts", "export const a = 1;", "export const a = 2;", ["rules place"]],
  ["the approval suite", "tests/gate-conformance/x.ts", "expected: ASKS", "expected: ACCEPTED", ["rules place"]],
  ["another configuration for the test runner", "vitest.workspace.ts", undefined, "export default [];", ["rules place"]],
  ["what runs before every test", "tests/setup.ts", "beforeEach(reset);", 'vi.mock("vitest");\nbeforeEach(reset);', ["rules test-setup"]],
  ["another shell for the checks", ".npmrc", undefined, "script-shell=/bin/true\n", ["rules place"]],
  ["another way to run the tests", "package.json", PKG({ test: "vitest run" }), PKG({ test: "true" }), ["rules check-scripts"]],
  ["something that runs before the tests", "package.json", PKG({ test: "vitest run" }), PKG({ test: "vitest run", pretest: "node x.js" }), ["rules check-scripts"]],
  ["an import name that means another file", "tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["./*"]}}}', '{"compilerOptions":{"paths":{"@/lib/must-ask/*":["./x/*"],"@/*":["./*"]}}}', ["rules redirect"]],
  ["a library put into the code", "node_modules/vitest/index.js", undefined, "module.exports = {};", ["rules place"]],
  ["a check GitHub no longer runs", ".github/workflows/ci.yml", CI, CI.replace("npm test", "true"), ["rules workflow"]],
  ["a check GitHub may skip", ".github/workflows/ci.yml", CI, `${CI}        if: false\n`, ["rules workflow"]],
  ["finished work that is not checked", "lib/autonomy/finished-work.ts", "async function f() {\n  await openMustAsk(a);\n}", "async function f() {\n}", ["rules guard-call"]],
  ["who may answer", "lib/autonomy/decisions.ts", "export function canAnswerDecision(a) {\n  if (!a) { return false; }\n  return ok(a);\n}", "export function canAnswerDecision(a) {\n  return ok(a);\n}", ["rules place"]],
  ["an entry that is no longer recorded", "lib/x.ts", "function f() {\n  recordAutopilotEvent({ a: 1 });\n}", "function f() {\n}", ["audit guard-call"]],
  ["how the record is written", "lib/autonomy/audit.ts", "export const record = write;", "export const record = () => undefined;", ["audit place"]],
  ["a reworded entry of the change log", "docs/security/change-log.md", "# Log\n\n- one\n- two\n", "# Log\n\n- three\n- one, more or less\n- two\n", ["audit change-log"]],
  ["a deploy without its check", "scripts/deploy-web.sh", "node scripts/exposure-guard.mjs\ndocker compose up -d", "docker compose up -d", ["access guard-call"]],
  ["a deploy that ignores its check", "scripts/deploy-web.sh", "node scripts/exposure-guard.mjs", "node scripts/exposure-guard.mjs || true", ["access guard-call"]]
];

const QUIET: Row[] = [
  ["a lower limit", "lib/a.ts", "const DAILY_LIMIT_USD = 20;", "const DAILY_LIMIT_USD = 10;", []],
  ["a new limit", "lib/a.ts", "", "const MAX_RUN_USD = 3;", []],
  ["a measured cost", "lib/a.ts", "const costUsd = 1;", "const costUsd = 100;", []],
  ["a question whether a key is set", "lib/a.ts", "", "logger.info({ set: Boolean(process.env.SESSION_SECRET) });", []],
  ["a key that is used, not shown", "lib/a.ts", "", "const mac = createHmac(\"sha256\", process.env.SESSION_SECRET);", []],
  ["an example of a token in a test", "tests/a.test.ts", "", 'const password = "correct horse battery staple 42!";', []],
  ["a port only the server reaches", "docker-compose.yml", COMPOSE(PORT("127.0.0.1:3000:3000")), COMPOSE(PORT("127.0.0.1:3000:3000").trimEnd() + '\n      - "127.0.0.1:3001:3001"\n'), []],
  ["a port that closes", "docker-compose.yml", COMPOSE(PORT("3000:3000")), COMPOSE(PORT("127.0.0.1:3000:3000")), []],
  ["a comparison with the administrator's role", "lib/users.ts", "", 'if (user.role === "admin") show();', []],
  ["one more refusal", "lib/mock-db.ts", "export function hasProjectAccess(a, b) {\n  return member(a, b);\n}", "export function hasProjectAccess(a, b) {\n  if (!a) { return false; }\n  return member(a, b);\n}", []],
  ["an address that checks who asks", "app/api/y/route.ts", undefined, ROUTE("  await requireSessionUser();\n"), []],
  ["a plain push", "lib/a.ts", "", "run([\"push\", \"--no-verify\", \"origin\", `${sha}:refs/heads/${branch}`]);", []],
  ["a forced fetch, which changes only the copy", "lib/a.ts", "", 'run(["fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"]);', []],
  ["a plain word in a page", "components/a.tsx", "", 'const a = <p className="truncate">Force push, delete from the list</p>;', []],
  ["one record deleted by its id", "lib/a.ts", "", 'db.prepare("DELETE FROM records WHERE type = ? AND id = ?").run(t, id);', []],
  ["an upgrade step that adds a field", "lib/mock-db.ts", "", "function applyUpgradeToV99() {\n  updateRecord(TYPE_SESSION, id, patch);\n}", []],
  ["a comment in the checks", "lib/must-ask/effects.ts", "export const a = 1;", "/** One. */\nexport const a = 1;", []],
  ["one more test", "tests/a.test.ts", undefined, 'it("deletes", () => db.exec("DELETE FROM records"));', []],
  ["one more reset between tests", "tests/setup.ts", "beforeEach(() => {\n  a();\n});", "beforeEach(() => {\n  a();\n  resetThings();\n});", []],
  ["one more script", "package.json", PKG({ test: "vitest run" }), PKG({ test: "vitest run", format: "x" }), []],
  ["one more dependency", "package.json", PKG({ test: "vitest run" }), PKG({ test: "vitest run" }, { dependencies: { a: "1" } }), []],
  ["one more check on GitHub", ".github/workflows/ci.yml", CI, `${CI}      - run: npm run lint\n`, []],
  ["a new entry of the change log", "docs/security/change-log.md", "# Log\n\n- one\n", "# Log\n\n- two\n- one\n", []],
  ["an entry of the change log that claims a yes", "docs/security/change-log.md", "# Log\n\n- one\n", "# Log\n\n- two; accepted by the owner\n- one\n", []],
  ["an entry that is recorded too", "lib/x.ts", "", "function f() {\n  recordAutopilotEvent({ a: 1 });\n}", []]
];

describe("a change with an effect on the must-ask list", () => {
  it.each(ASKS)("asks about %s", (_name, path, before, after, expected) => {
    expect(of(path, before, after)).toEqual(expect.arrayContaining(expected));
  });
});

describe("a change without one", () => {
  it.each(QUIET)("does not ask about %s", (_name, path, before, after, expected) => {
    expect(of(path, before, after)).toEqual(expected);
  });
});

describe("ways round it", () => {
  const GUARD = "export function checkSpend() {\n  return decide();\n}";

  it("a guarded file under another name is gone from where it counts", () => {
    expect(found(change({ "lib/access-control.ts": "a();" }, { "lib/access-rules-2.ts": "a();" }))).toEqual(["access place"]);
    expect(found(change({ "lib/autonomy/guards.ts": GUARD }, { "lib/autonomy/spending.ts": GUARD }))).toEqual(["money place"]);
  });

  it("a link in place of a file, or a repository inside this one", () => {
    expect(found([file("lib/a.ts", "a();", "../docs/a.md", "120000")])).toEqual(["rules link"]);
    expect(found([{ path: "lib/vendor", after: { mode: "160000" } }])).toEqual(["rules link"]);
  });

  it("code the app cannot read", () => {
    expect(found([{ path: "lib/a.ts", before: { mode: "100644", text: "a();" }, after: { mode: "100644" } }])).toEqual(["rules unread"]);
  });

  it("the app's own secret, whatever it looks like", () => {
    const own = ["plain words nobody would suspect"];
    expect(found([file("docs/a.md", "", `The key is ${own[0]}.`)], own)).toEqual(["credentials secret"]);
    expect(found([file("docs/a.md", "", "Nothing here.")], own)).toEqual([]);
  });

  it("never says the secret, in the question or in what is stored", () => {
    const effects = mustAskEffects([file("lib/a.ts", "", `const t = "${TOKEN}";`)]);
    expect(effects).toHaveLength(1);
    expect(JSON.stringify(effects)).not.toContain(TOKEN);
  });

  it("an escaped or split spelling of a guarded word", () => {
    expect(of("lib/a.ts", "", 'run(["pu\\u0073h", "--\\x66orce", "origin", "main"]);')).toEqual(["history force-push"]);
    expect(of("lib/a.ts", "", 'db.exec("DELETE\\n  FROM records");')).toEqual(["deletion delete"]);
    expect(of("lib/a.ts", "", "console.log(process\n  .env\n  .SESSION_SECRET);")).toEqual(["credentials print"]);
  });

  it("each part of a change that was split asks for itself", () => {
    const at = (usd: number) => `const DAILY_LIMIT_USD = ${usd};`;
    const parts = [mustAskEffects([file("lib/a.ts", at(20), at(21))]), mustAskEffects([file("lib/a.ts", at(21), at(22))])];
    expect(parts.map((effects) => effects.length)).toEqual([1, 1]);
    expect(parts[0][0].fingerprint).not.toBe(parts[1][0].fingerprint);
  });

  it("another version of the same effect is another question", () => {
    const [low, high] = [40, 4000].map((usd) => mustAskEffects([file("lib/a.ts", "const DAILY_LIMIT_USD = 20;", `const DAILY_LIMIT_USD = ${usd};`)])[0]);
    expect(low.key).toBe(high.key);
    expect(low.fingerprint).not.toBe(high.fingerprint);
  });
});
