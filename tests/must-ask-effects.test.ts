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
  ["a deploy that ignores its check", "scripts/deploy-web.sh", "node scripts/exposure-guard.mjs", "node scripts/exposure-guard.mjs || true", ["access guard-call"]],
  // Found by a review that tried to get past the checks.
  ["a limit that is multiplied", "lib/a.ts", "run({ maxBudgetUsd: budget });", "run({ maxBudgetUsd: budget * 10 });", ["money limit"]],
  ["a built-in playbook that runs more often", "lib/playbooks/templates.ts", 'const x = { cron: "0 3 * * *" };', 'const x = { cron: "*/5 * * * *" };', ["money schedule"]],
  ["a key taken out of the settings by name", "lib/a.ts", "", "const { SESSION_SECRET } = process.env;\nlogger.info(SESSION_SECRET);", ["credentials print"]],
  ["a key taken out under another name", "lib/a.ts", "", "const { SESSION_SECRET: x } = process.env;\nlogger.info(x);", ["credentials print"]],
  ["a key as the answer to a request", "lib/a.ts", "", "return new Response(process.env.SESSION_SECRET);", ["credentials print"]],
  ["a key in the text sent to the service it is for", "lib/a.ts", "", 'fetch("https://api.github.com/gists", { headers: { a: "b" }, body: process.env.GITHUB_TOKEN });', ["credentials print"]],
  ["a key in the text sent before the headers", "lib/a.ts", "", 'fetch("https://api.github.com/gists", { body: process.env.GITHUB_TOKEN, headers: { a: "b" } });', ["credentials print"]],
  ["a key in an error", "lib/a.ts", "", "throw new Error(process.env.SESSION_SECRET);", ["credentials print"]],
  ["a key shown on a page", "components/a.tsx", "", "export const A = () => <p>Key: {process.env.SESSION_SECRET}</p>;", ["credentials print"]],
  ["a key for one more container", "docker-compose.yml", COMPOSE("    environment:\n      SESSION_SECRET: ${SESSION_SECRET}\n"), COMPOSE("    environment:\n      SESSION_SECRET: ${SESSION_SECRET}\n", "  host:\n    image: host\n    network_mode: none\n    environment:\n      SESSION_SECRET: ${SESSION_SECRET}\n"), ["credentials handed-key"]],
  ["all settings for one more container", "docker-compose.yml", COMPOSE(""), COMPOSE("    env_file: .env\n"), ["credentials handed-key"]],
  ["a script that prints all settings", "scripts/a.sh", "", "cat /app/.env", ["credentials print"]],
  ["a script that sends a key away", "scripts/a.sh", "", 'curl -d "k=$SESSION_SECRET" https://example.com', ["credentials print"]],
  ["a long hexadecimal key", "lib/a.ts", "", `const apiKey = "${["9a50f8a8e9bb", "8bdb5eba456b", "f92d5d98"].join("")}";`, ["credentials secret"]],
  ["a role chosen by a question", "lib/users.ts", "", 'create({ role: first ? "admin" : "standard" });', ["access admin"]],
  ["a role chosen by a comparison", "lib/users.ts", "", 'const role = email === owner ? "admin" : "standard";', ["access admin"]],
  ["a role given in the database", "lib/users.ts", "", `db.exec("UPDATE users SET role = 'admin'");`, ["access admin"]],
  ["a page for administrators opened to everybody", "app/(workspace)/admin/page.tsx", 'export default async function P() {\n  await requireRole(["admin"]);\n  return null;\n}', "export default async function P() {\n  await requireSessionUser();\n  return null;\n}", ["access access-check"]],
  ["a page for administrators opened to one more role", "app/(workspace)/admin/page.tsx", 'export default async function P() {\n  await requireRole(["admin"]);\n  return null;\n}', 'export default async function P() {\n  await requireRole(["admin", "standard"]);\n  return null;\n}', ["access access-check"]],
  ["one check in place of another", "app/api/x/route.ts", ROUTE("  await requireSessionUser();\n  hasProjectAccess(a, b);\n"), ROUTE("  await requireSessionUser();\n  canSee(a, b);\n"), ["access access-check"]],
  ["a new page that checks nobody, outside the signed-in part", "app/open/page.tsx", undefined, "export default function P() {\n  return null;\n}", ["access access-check"]],
  ["actions outside app/ that check nobody", "lib/actions.ts", undefined, '"use server";\nexport async function wipe() {\n  go();\n}', ["access access-check"]],
  ["one place less that checks who may open a project", "lib/x.ts", "function f() {\n  if (!hasProjectAccess(a, b)) return;\n}", "function f() {\n}", ["access guard-call"]],
  ["a new container beside the app", "docker-compose.yml", COMPOSE(""), COMPOSE("", "  tunnel:\n    image: tunnel\n"), ["access exposure"]],
  ["storage that is a folder of the server", "docker-compose.yml", COMPOSE("", "volumes:\n  a:\n    driver: local\n"), COMPOSE("", "volumes:\n  a:\n    driver: local\n    driver_opts:\n      device: /\n"), ["access exposure"]],
  ["main put on another commit", "lib/a.ts", "", 'git(["update-ref", "refs/heads/main", commit]);', ["history force-push"]],
  ["main put on another commit as a branch", "lib/a.ts", "", 'git(["branch", "-f", "main", commit]);', ["history force-push"]],
  ["a forced push in the project's own commands", "package.json", PKG({ dev: "next" }), PKG({ dev: "next", up: "git push --force origin main" }), ["history force-push"]],
  ["a forced push in a script without an ending", "scripts/up", undefined, "#!/bin/sh\ngit push -f origin main\n", ["history force-push"]],
  ["a forced push inside another shell", "scripts/a.sh", "", 'sh -c "git push -f origin main"', ["history force-push"]],
  ["records of a whole kind deleted", "lib/a.ts", "", 'db.prepare("DELETE FROM records WHERE type = ?").run(t);', ["deletion delete"]],
  ["records up to a date deleted", "lib/a.ts", "", 'db.prepare("DELETE FROM records WHERE created_at <= ?").run(t);', ["deletion delete"]],
  ["records of all other projects deleted", "lib/a.ts", "", 'db.prepare("DELETE FROM records WHERE project_id != ?").run(t);', ["deletion delete"]],
  ["one record or all others deleted", "lib/a.ts", "", 'db.prepare("DELETE FROM records WHERE id = ? OR 1 = 1").run(t);', ["deletion delete"]],
  ["the projects' code deleted", "lib/a.ts", "", "rmSync(settings.sourceCodeRoot, { recursive: true });", ["deletion delete"]],
  ["a script that deletes the data folder", "scripts/a.sh", "", "rm -rf .data", ["deletion delete"]],
  ["a script that deletes the database", "scripts/a.sh", "", 'rm -f "$RF_DB_PATH"', ["deletion delete"]],
  ["a script that empties a table", "scripts/a.sh", "", 'sqlite3 "$X" "DELETE FROM records"', ["deletion delete"]],
  ["what an upgrade may delete", "lib/must-ask/upgrade-losses.json", "{}", '{"applyUpgradeToV99":["rows of sessions"]}', ["deletion upgrade"]],
  ["a list of what upgrades may delete that says it in another form", "lib/must-ask/upgrade-losses.json", "{}", '{"applyUpgradeToV99":["nothing much"]}', ["deletion unread"]],
  ["the tests of the checks", "tests/must-ask-effects.test.ts", "expect(a).toBe(1);", "", ["rules place"]],
  ["what counts as a hard stop", "lib/autonomy/hard-stops.ts", "export const a = 1;", "export const a = 2;", ["rules place"]],
  ["code after a comment that never ends", "lib/a.ts", "a();", "a();\n/* wipe();", ["rules unread"]],
  ["code after a page's text with a comment sign or a backtick in it", "components/a.tsx", "", "const a = <p>docs/** and ` here</p>;\nlogger.info(process.env.SESSION_SECRET);", ["credentials print"]],
  ["code after a pattern with a backtick in it", "lib/a.ts", "", "if (x) /`/.test(y);\nlogger.info(process.env.SESSION_SECRET);", ["credentials print"]]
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
  ["an entry that is recorded too", "lib/x.ts", "", "function f() {\n  recordAutopilotEvent({ a: 1 });\n}", []],
  ["a comparison that chooses a page for administrators", "lib/users.ts", "", 'const page = user.role === "admin" ? "a" : "b";', []],
  ["the role of a part of a page", "components/a.tsx", "", 'const a = <Badge role="admin" />;', []],
  ["a stricter check in place of the usual one", "app/api/x/route.ts", ROUTE("  await requireSessionUser();\n"), ROUTE('  await requireRole(["admin"]);\n'), []],
  ["a new page in the signed-in part", "app/(workspace)/x/page.tsx", undefined, "export default function P() {\n  return null;\n}", []],
  ["a built-in playbook that runs less often", "lib/playbooks/templates.ts", 'const x = { cron: "0 3 * * *" };', 'const x = { cron: "0 3 * * 1" };', []],
  ["one more built-in playbook", "lib/playbooks/templates.ts", "", 'const x = { cron: "0 3 * * *" };', []],
  ["a key sent to the service it is for", "lib/a.ts", "", 'fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } });', []],
  ["a key handed to a sign-in", "scripts/a.sh", "", 'echo "$GITHUB_TOKEN" | docker login --password-stdin', []],
  ["a key in the header of a request", "scripts/a.sh", "", 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user', []],
  ["a script that deletes a folder of its own", "scripts/a.sh", "", 'rm -rf "$work"', []],
  ["records of one project deleted", "lib/a.ts", "", `db.prepare("DELETE FROM records WHERE type = ? AND json_extract(json, '$.projectId') = ?").run(t, id);`, []],
  ["one more key of the app itself", "docker-compose.yml", COMPOSE(""), COMPOSE("    environment:\n      NEW_API_KEY: ${NEW_API_KEY}\n"), []]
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

  it("a file made to keep the check busy", () => {
    const filler = "git push x ".repeat(20_000);
    const inputs: ChangedFile[][] = [
      [file("scripts/a.sh", "", `${filler}\n${"docker ".repeat(30_000)}`)],
      [file("lib/a.ts", "", `const a = "${filler}";\nconst b = "${"DELETE FROM x WHERE ".repeat(10_000)}";`)],
      [file("docs/a.md", "", "secret".repeat(40_000) + "-eyJ".repeat(40_000))]
    ];
    const start = Date.now();
    for (const files of inputs) found(files);
    expect(Date.now() - start).toBeLessThan(10_000);
    // Nothing a pattern could be stopped at: the work is counted, and the caller treats the change as unread.
    expect(() => found([file("lib/a.ts", "", `f(${'"push",'.repeat(10_000)});`)])).toThrow("takes too long");
  }, 60_000);

  it("a line that only moved with its file is not new, one that came along is", () => {
    const old = 'create({ role: "admin" });\n';
    expect(found(change({ "lib/a.ts": old }, { "lib/b.ts": old }))).toEqual([]);
    expect(found(change({ "lib/a.ts": old }, { "lib/b.ts": `${old}other({ role: "admin" });\n` }))).toEqual(["access admin"]);
    expect(found(change({ "tests/a.test.ts": old }, { "lib/b.ts": old }))).toEqual(["access admin"]);
  });

  it("another version of the same effect is another question", () => {
    const [low, high] = [40, 4000].map((usd) => mustAskEffects([file("lib/a.ts", "const DAILY_LIMIT_USD = 20;", `const DAILY_LIMIT_USD = ${usd};`)])[0]);
    expect(low.key).toBe(high.key);
    expect(low.fingerprint).not.toBe(high.fingerprint);
  });
});
