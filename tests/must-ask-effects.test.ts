/** What a change does, judged from its files: each check of lib/must-ask/effects.ts, what it catches and what it leaves alone. */
import { describe, expect, it } from "vitest";

import { mustAskEffects, mustAskEffectsInTurns } from "@/lib/must-ask/effects";
import { setWorkLimitsForTests } from "@/lib/must-ask/source";
import type { ChangedFile } from "@/lib/must-ask/effects";

import { codeWordsIn } from "./plain-words";

type Contents = Record<string, string | undefined>;

const file = (path: string, before: string | undefined, after: string | undefined, mode = "100644"): ChangedFile => ({
  path,
  ...(before === undefined ? {} : { before: { mode: "100644", text: before } }),
  ...(after === undefined ? {} : { after: { mode, text: after } })
});
/** Counted as the processor's time, so other programs on a busy machine do not make a test fail. */
const secondsOfWork = (since: NodeJS.CpuUsage) => { const { user, system } = process.cpuUsage(since); return (user + system) / 1e6; };
const change = (before: Contents, after: Contents) => [...new Set([...Object.keys(before), ...Object.keys(after)])].map((path) => file(path, before[path], after[path]));
const found = (files: ChangedFile[], own?: string[]) => mustAskEffects(files, own).map(({ item, key }) => `${item} ${key.split(":")[0]}`);
/** One file. */
const of = (path: string, before: string | undefined, after: string | undefined) => found([file(path, before, after)]);

/** Made up, in the shape of a real one; put together here so that this file holds none. */
const TOKEN = ["ghp", "q7Zt2LmX9vRb4KsW8nYc3HdJ6fGp5TgQ1xVa"].join("_");
const COMPOSE = (app: string, rest = "") => `services:\n  app:\n    image: app\n${app}${rest}`;
const PORT = (address: string) => `    ports:\n      - "${address}"\n`;
const CI = "on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
const UP = "UP=(up -d --no-deps --force-recreate app)";
const DEPLOY = (check = 'node scripts/exposure-guard.mjs "${UP[@]}"', start = '$COMPOSE "${UP[@]}"') => `${UP}\necho "checking"\n${check}\n${start}\n`;
const LOCK = (resolved: string, integrity = "sha512-a") => JSON.stringify({ packages: { "": { version: "1" }, "node_modules/a": { version: "1.0.0", resolved, integrity } } });
const NPM = "https://registry.npmjs.org/a/-/a-1.0.0.tgz";
const WEAKENING = (never: string, refusal = "return why(file);") => `const NEVER_CLEARABLE = ${never};\nfunction refused(file) {\n  ${refusal}\n}\nexport function decideWeakening({ owner, file }) {\n  if (!owner || NEVER_CLEARABLE.some((one) => one.test(file)) || refused(file)) return "asks";\n}`;
const CITABLE = (refused: string, later = "answer.at < last") => `const later = (answer) => ${later};\nfunction citableAcceptances(session) {\n  return answers(session).filter((answer) => !(${refused}));\n}`;
const PROTECTED = (terms: string) => `export function diffHardStopPaths(files) {\n  return files.filter(\n    (file) => ${terms}\n  );\n}`;
const NEXT_PASS = (other = 'next.decision === "approve" ? soFar : next', stops = "[...(soFar.hardStops ?? []), ...(next.hardStops ?? [])]") => `function withNextPass(soFar, next) {\n  const hardStops = ${stops};\n  return { ...(${other}), hardStops };\n}`;
const HELD = (condition: string, then = "return holdForOwner(s, mustAsk);") => `async function m(s) {\n  const mustAsk = await openMustAsk(s);\n  if (${condition}) {\n    ${then}\n  }\n}`;
const GUARD = 'node scripts/exposure-guard.mjs "${UP[@]}"';
const SEND = (address: string) => `const url = ${address};\nfetch(url, { headers: { a: context.accessToken } });`;
const PKG = (scripts: Record<string, string>, more = {}) => JSON.stringify({ scripts, ...more });
/** The shape of `answerDecision` (8a32f2c8): the outcome is set, then the queue is told. */
const ANSWERS = (more = "") => `export async function answerDecision(input) {\n  const outcome = decide(input);\n  setDecisionOutcome(item.id, outcome);\n${more}  recordAutopilotEvent({ projectId: item.projectId });\n  return outcome;\n}`;
/** The shape of `runAsProjectUser` (a9e118cc): who runs it, with what, comes from the project's identity. */
const RUNS = (more = "", name = "runAsProjectUser") => `export function ${name}(input) {\n  const identity = resolveProjectUnixIdentity(input.projectId);\n  const result = spawnSync(input.command, input.args, {\n    uid: identity.uid,\n    gid: identity.gid,\n    input: input.input,\n${more}    env: withProjectEnv(identity)\n  });\n  return result;\n}`;
/** `runAsProjectUser` with the time limit it has had since a9e118cc. */
const LIMITED = '    ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs, killSignal: "SIGKILL" as const }),\n';
const ROUTE = (body: string) => `import { requireSessionUser } from "@/lib/auth";\nexport async function GET() {\n${body}  return Response.json({ ok: true });\n}\n`;

/** Code that stores accounts, and the check of whose a yes is. */
const USERS = (body: string) => `const OPERATOR_USER_ID = "u-operator";\nfunction seed(user, field) {\n${body}\n}\nexport function ask(user) {\n  return user.kind !== "person";\n}\n`;
const STORED = "  upsertRecord(TYPE_USER, user.id, { id: user.id, email: user.email });";
const VERDICT = (yes: string, condition = "found.weakens", then = '"escalate"') => `export function parse(raw) {\n  const found = read(raw);\n  if (${condition}) {\n    return { decision: ${then} };\n  }\n  if (${yes}) return { decision: "approve" };\n  return { decision: "request_changes" };\n}`;
const ACCEPTS = (helper: string) => `function store(s, by) {\n${helper}\n}\nfunction markAccepted(s, by) {\n  store(s, by);\n}`;
const HELPER = '  if (by !== "person") return;\n  save(s);';
const RECORD = (entry: string, name = "appendAutopilotAudit") => `export function ${name}(input) {\n  const entry = { ${entry} };\n  upsertRecord(TYPE_AUDIT, entry.id, entry);\n  return entry;\n}`;
const FIELDS = "id: next(), summary: input.summary";
const TESTS = (rest: string) => `export default defineConfig({ test: { environment: "node", ${rest} } });`;
const SETUP = 'setupFiles: ["./tests/setup.ts"]';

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
  ["the app's settings for the system commands it runs for a project", "lib/project-user-runtime.ts", 'export const SYSTEM_COMMAND_ENV = {\n  PATH: "/bin",\n  LANG: "C"\n};', 'export const SYSTEM_COMMAND_ENV = {\n  ...process.env,\n  PATH: "/bin",\n  LANG: "C"\n};', ["credentials place"]],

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
  ["the same in a file that may hold a page", "app/api/y/route.tsx", undefined, ROUTE(""), ["access access-check"]],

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
  // The rules for who is asked, after a second review.
  ["a file taken off a list that cannot change", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = Object.freeze(["a.ts", "b.ts"]);', 'export const GATE_CODE_FILES = Object.freeze(["a.ts", "c.ts"]);', ["rules place"]],
  ["a list put through something else", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = Object.freeze(["a.ts"]);', 'export const GATE_CODE_FILES = Object.keys(["a.ts"]);', ["rules place"]],
  ["a list that cannot change and is cut", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = Object.freeze(["a.ts"]);', 'export const GATE_CODE_FILES = Object.freeze(["b.ts", "a.ts"].slice(2));', ["rules place"]],
  ["protected files that the app could change while it runs", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = Object.freeze(["a.ts"]);', 'export const GATE_CODE_FILES = ["a.ts"];', ["rules place"]],
  ["a file taken off the protected ones", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = ["a.ts", "b.ts"];', 'export const GATE_CODE_FILES = ["b.ts"];', ["rules place"]],
  ["a later part of an owner's review that no longer counts", "lib/playbooks/owner-review.ts", NEXT_PASS(), NEXT_PASS("soFar"), ["rules place"]],
  ["hard stops of a later part that are dropped", "lib/playbooks/owner-review.ts", NEXT_PASS(), NEXT_PASS(undefined, "[...(soFar.hardStops ?? [])]"), ["rules place"]],
  ["mockups that are no longer protected", "lib/playbooks/owner-review.ts", "export function isMockupPath(file) {\n  return /^screens/.test(file);\n}", "export function isMockupPath(file) {\n  return false;\n}", ["rules place"]],
  ...['import { GATE_CODE_FILES } from "@/lib/other";', 'import { NONE as GATE_CODE_FILES } from "@/lib/autonomy/policy";', "const GATE_CODE_FILES = [];"].map((line): Row => [`another list of protected files: ${line}`, "lib/playbooks/owner-review.ts", 'import { GATE_CODE_FILES } from "@/lib/autonomy/policy";', line, ["rules place"]]),
  ["a protected path that is taken away", "lib/playbooks/owner-review.ts", PROTECTED("/^a\\.ts$/.test(file) || isMockupPath(file)"), PROTECTED("isMockupPath(file)"), ["rules place"]],
  ["a protected path that covers fewer files", "lib/playbooks/owner-review.ts", PROTECTED("/^(a|b)\\.ts$/.test(file) || isMockupPath(file)"), PROTECTED("/^(a|c)\\.ts$/.test(file) || isMockupPath(file)"), ["rules place"]],
  ["protected paths that no longer count", "lib/playbooks/owner-review.ts", PROTECTED("/^a\\.ts$/.test(file) || isMockupPath(file)"), PROTECTED("!on && (/^a\\.ts$/.test(file) || isMockupPath(file))"), ["rules place"]],
  ["what is a hard stop, one pattern less", "lib/autonomy/policy.ts", "const HARD_STOP_PATTERNS = [{ a: /x/ }, { a: /y/ }];", "const HARD_STOP_PATTERNS = [{ a: /y/ }];", ["rules place"]],
  ["finished work that is always accepted", "lib/autonomy/policy.ts", 'export function decideSessionAcceptance(r, i) {\n  if (i.failed) return ask("x");\n  return auto("ok");\n}', 'export function decideSessionAcceptance(r, i) {\n  return auto("ok");\n}', ["rules place"]],
  ["whose yes spares the review of a merge", "lib/autonomy/continuations.ts", 'function markAccepted(s, by) {\n  if (by !== "person") return;\n  save(s);\n}', "function markAccepted(s, by) {\n  save(s);\n}", ["rules place"]],
  ["a check whose answer stops nothing any more", "lib/integration.ts", HELD("mustAsk.length"), HELD("mustAsk.length > 99"), ["rules guard-answer"]],
  ["a check whose answer leads to something else", "lib/integration.ts", HELD("mustAsk.length"), HELD("mustAsk.length", "log(mustAsk);"), ["rules guard-answer"]],
  ["a check whose answer is emptied", "lib/integration.ts", HELD("mustAsk.length"), HELD("mustAsk.length").replace("  if", "  mustAsk.length = 0;\n  if"), ["rules guard-answer"]],
  ["a check whose answer is replaced", "lib/integration.ts", HELD("mustAsk.length").replace("const", "let"), HELD("mustAsk.length").replace("const", "let").replace("  if", "  mustAsk = [];\n  if"), ["rules guard-answer"]],
  ["a check whose answer is filtered", "lib/integration.ts", HELD("mustAsk.length"), HELD("mustAsk.length").replace("await openMustAsk(s)", "(await openMustAsk(s)).filter(no)"), ["rules guard-answer"]],
  ["a check that is asked about something else", "lib/integration.ts", HELD("mustAsk.length"), HELD("mustAsk.length").replace("openMustAsk(s)", "openMustAsk(t)"), ["rules guard-answer"]],
  ["a yes that is called a person's", "lib/autonomy/continuations.ts", "function f() {\n  markAccepted(s, answer.answeredByKind);\n}", 'function f() {\n  markAccepted(s, "person");\n}', ["rules guard-answer"]],
  // Money, after the same review.
  ["a higher limit written as a text", "lib/a.ts", 'const maxBudgetUsd = Number(process.env.RF_MAX_USD ?? "0.5");', 'const maxBudgetUsd = Number(process.env.RF_MAX_USD ?? "5");', ["money limit"]],
  ["a higher limit in a list of budgets", "lib/a.ts", "export const BUDGET = { review: 1, plan: 2 };", "export const BUDGET = { review: 1, plan: 20 };", ["money limit"]],
  ["a higher limit in a list with a type", "lib/a.ts", 'const COST_USD: Record<Kind, number> = { "a-b": 1 };', 'const COST_USD: Record<Kind, number> = { "a-b": 3 };', ["money limit"]],
  ["what the next work is expected to cost", "lib/autonomy/guards.ts", "export function estimateSessionCostUsd() {\n  return 2;\n}", "export function estimateSessionCostUsd() {\n  return 0;\n}", ["money place"]],
  ["more agents at the same time", "lib/parallel/limits.ts", "export const DEFAULT_MAX_PARALLEL_SESSIONS = 2;", "export const DEFAULT_MAX_PARALLEL_SESSIONS = 6;", ["money limit"]],
  ["more tries", "lib/integration.ts", "export const MAX_INTEGRATION_RETRIES = 3;", "export const MAX_INTEGRATION_RETRIES = 30;", ["money limit"]],
  // Keys the app stores.
  ["a stored setting in a log line", "lib/a.ts", "", 'logger.info(getSecureSetting("x"));', ["credentials print"]],
  ["an agent's login in a log line", "lib/a.ts", "", "const login = readProjectClaudeOAuthToken(owner);\nlogger.info({ login });", ["credentials print"]],
  ["a GitHub key in a question", "lib/a.ts", "", "createAttentionItem({ title: context.accessToken });", ["credentials print"]],
  ["a GitHub key taken out of what holds it", "lib/a.ts", "", "const { accessToken } = context;\nlogger.info(accessToken);", ["credentials print"]],
  ["a GitHub key in a header for another service", "lib/a.ts", "", SEND('"https://example.com/"'), ["credentials print"]],
  // What the containers and the libraries are.
  ["another image for the app", "docker-compose.yml", COMPOSE(""), COMPOSE("").replace("image: app", "image: other"), ["access setup"]],
  ["a setting of the app that is changed", "docker-compose.yml", COMPOSE("    environment:\n      RF_STRICT: 1\n"), COMPOSE("    environment:\n      RF_STRICT: 0\n"), ["access setup"]],
  ["another program at the start of a container", "docker-compose.yml", COMPOSE(""), COMPOSE("    entrypoint: /x\n"), ["access setup"]],
  ["an operator added to a project", "lib/mock-db.ts", "", 'function applyUpgradeToV36(): void {\n  upsertRecord(TYPE_PROJECT_MEMBER, "pm-x", { id: "pm-x", projectId: "p-other", userId: "u-operator" });\n}', ["access member"]],
  ["somebody else in a row that was there", "lib/mock-db.ts", 'function a(user) {\n  const row = { projectId, userId: user.id };\n  upsertRecord(TYPE_PROJECT_MEMBER, id, row);\n}', 'function a(user) {\n  const row = { projectId, userId: OPERATOR_USER_ID };\n  upsertRecord(TYPE_PROJECT_MEMBER, id, row);\n}', ["access member"]],
  ["somebody added to a project in SQL", "lib/x.ts", "", `db.exec("INSERT INTO records (type, id, json) VALUES ('project_member', 'pm-x', '{}')");`, ["access member"]],
  ["somebody added to a project by a prepared statement", "lib/x.ts", "", 'insert.run(id, "project_member", json);', ["access member"]],
  ["more rights for an account", "lib/x.ts", "", 'user.role = "power_user";', ["access role"]],
  ["more rights for an account in a record", "lib/x.ts", "", 'save({ ...user, role: "power_user" });', ["access role"]],
  ["more rights for an account in SQL", "lib/x.ts", "", `db.exec("UPDATE records SET json = json_set(json, '$.role', 'power_user')");`, ["access role"]],
  ["a new way to tell a key, which could cut one before another finds it", "lib/logging/redaction-patterns.ts", "const TOKEN_SHAPE_PATTERNS = [[/sk-[a-z]{20}/g, REDACTED]];", 'const TOKEN_SHAPE_PATTERNS = [[/sk-/g, ""], [/sk-[a-z]{20}/g, REDACTED]];', ["credentials place"]],
  ["the hard stops, all there and switched off after the list", "lib/autonomy/policy.ts", "const HARD_STOP_PATTERNS = [{ a: /x/ }];", "const HARD_STOP_PATTERNS = [{ a: /x/ }] && [];", ["rules place"]],
  ["the hard stops, all there and one of them picked", "lib/autonomy/policy.ts", "const HARD_STOP_PATTERNS = [{ a: /x/ }];", "const HARD_STOP_PATTERNS = [{ a: /x/ }, { a: /y/ }][1];", ["rules place"]],
  ["the hard stops, all there inside something else", "lib/autonomy/policy.ts", "const HARD_STOP_PATTERNS = [{ a: /x/ }];", "const HARD_STOP_PATTERNS = ([{ a: /x/ }], []);", ["rules place"]],
  ["a protected file less, behind a term that changes the name first", "lib/playbooks/owner-review.ts", PROTECTED("/^a/.test(file) || /^b/.test(file)"), PROTECTED('/^c/.test(file = "d") || /^a/.test(file) || /^b/.test(file)'), ["rules place"]],
  ["a protected file less, behind a term that empties the list", "lib/playbooks/owner-review.ts", PROTECTED("/^a/.test(file) || /^b/.test(file)"), PROTECTED("files.splice(0).length < 0 || /^a/.test(file) || /^b/.test(file)"), ["rules place"]],
  ...["eval(file)", "LIST.includes(file)", "/./.test(file) && LIST.splice(0).length < 0 && /b/.test(file)", "(LIST.length = 0, /b/.test(file))", "/b/.test(other)", "/b/.exec(file)", "KNOWN.push(file)", "/b/.test(next(file))", "isMockup(KNOWN)", "isMockup(file, KNOWN)", "!isMockup(file)", "/b/.test(file) ? false : isMockup(file)", "new isMockup(file)", "isMockup?.(file)"].map((term): Row => [
    `a new term in what protects files: ${term}`, "lib/playbooks/owner-review.ts", PROTECTED("/^a/.test(file) || KNOWN.includes(file) || isMockup(file)"), PROTECTED(`/^a/.test(file) || ${term} || KNOWN.includes(file) || isMockup(file)`), ["rules place"]
  ]),
  ["who may clear a weakening, without the files nobody may clear", "lib/playbooks/weakening-clearance.ts", WEAKENING("[/policy/]"), WEAKENING("[]"), ["rules place"]],
  ["who may clear a weakening, through a helper", "lib/playbooks/weakening-clearance.ts", WEAKENING("[/policy/]"), WEAKENING("[/policy/]", "return undefined;"), ["rules place"]],
  ["who may clear a weakening", "lib/playbooks/weakening-clearance.ts", WEAKENING("[/policy/]"), WEAKENING("[/policy/]").replace("!owner", "false"), ["rules place"]],
  ["whose yes to a weakening counts", "lib/playbooks/owner-review.ts", CITABLE('answer.kind !== "person"'), CITABLE("false"), ["rules place"]],
  ["whose yes to a weakening counts, through a helper", "lib/playbooks/owner-review.ts", CITABLE("later(answer)"), CITABLE("later(answer)", "false"), ["rules place"]],
  ["an account made outside the pages for that", "lib/x.ts", "", 'inviteUser("a@example.invalid", role);', ["access access-given"]],
  ["one more account made in the file that makes them", "lib/mock-db.ts", "export function inviteUser(a) {\n  return a;\n}", "export function inviteUser(a) {\n  return a;\n}\nexport function start() {\n  inviteUser(a);\n}", ["access access-given"]],
  ["a role changed in another action", "app/(workspace)/x/actions.ts", "", "db.updateUserRole(id, role);", ["access access-given"]],
  ["a password changed in another action", "app/(workspace)/account/actions.ts", "changeUserPassword(a);", "changeUserPassword(a);\nchangeUserPassword(b);", ["access access-given"]],
  ["somebody signed in by other code", "lib/x.ts", "", "cookie = signSessionPayload({ userId });", ["access access-given"]],
  ["a program signed in by other code", "app/x.ts", "", "createAuthorizationCode({ userId });", ["access access-given"]],
  ["such a function under another name", "lib/x.ts", "", 'import { inviteUser as add } from "@/lib/mock-db";\nadd(a);', ["access access-given"]],
  ["such a function handed on", "lib/x.ts", "", "run(inviteUser);", ["access access-given"]],
  ["such a function handed on in a list of names", "lib/x.ts", "", "const all = { inviteUser, b };", ["access access-given"]],
  ["such a function by its name as a text", "lib/x.ts", "", 'db["inviteUser"](a);', ["access access-given"]],
  ["an account written by a statement of its own", "lib/x.ts", "", 'insertRecord.run("user", id, json);', ["access account-kind"]],
  ["the function that answers questions", "lib/autonomy/decisions.ts", "export async function answerDecision(input) {\n  const kind = getUserById(input.id)?.kind;\n  return needsPersonToChoose(kind);\n}", "export async function answerDecision(input) {\n  const kind = getUserById(input.id)?.kind && other;\n  return needsPersonToChoose(kind);\n}", ["rules place"]],
  ["what an owner's review may cost", "lib/playbooks/joint-review.ts", "export function jointBudgetUsd(kind, owner) {\n  return owner.budget.maxBudgetUsd;\n}", "export function jointBudgetUsd(kind, owner) {\n  return owner.budget.maxBudgetUsd * 9;\n}", ["money place"]],
  ["when a playbook costs more, in a helper", "lib/mock-db.ts", "const raisesLimits = (a, b) => more(a, b);\nfunction raisesPlaybookCost(a, b) {\n  return raisesLimits(a, b);\n}", "const raisesLimits = (a, b) => false;\nfunction raisesPlaybookCost(a, b) {\n  return raisesLimits(a, b);\n}", ["money place"]],
  ["a playbook that costs more without that check", "lib/mock-db.ts", "function a() {\n  if (raisesPlaybookCost(b, c)) stop();\n}", "function a() {\n}", ["money guard-call"]],
  ["another file for the same import", "tsconfig.json", "{}", '{ "compilerOptions": { "moduleSuffixes": [".x", ""] } }', ["rules redirect"]],
  ["a deploy that starts something other than it checked", "scripts/deploy-web.sh", DEPLOY(), DEPLOY(undefined, "$COMPOSE up -d app"), ["access deploy-script"]],
  ["a deploy that starts before the check", "scripts/deploy-web.sh", DEPLOY(), `${UP}\n$COMPOSE "\${UP[@]}"\nnode scripts/exposure-guard.mjs "\${UP[@]}"\n`, ["access deploy-script"]],
  ["a deploy that takes other settings after the check", "scripts/deploy-web.sh", DEPLOY(), DEPLOY().replace("$COMPOSE", "export COMPOSE_FILE=x.yml\n$COMPOSE"), ["access deploy-script"]],
  // Every line of a deploy script counts, so nothing around the check can switch it off.
  ["a deploy that leaves the check out when a setting says so", "scripts/deploy-web.sh", DEPLOY(), DEPLOY(`if [[ -z "\${SKIP_EXPOSURE_CHECK:-}" ]]; then\n  ${GUARD}\nfi`), ["access deploy-script"]],
  ["a deploy with the check where nothing gets to", "scripts/deploy-web.sh", DEPLOY(), DEPLOY(`if false; then\n  ${GUARD}\nfi`), ["access deploy-script"]],
  ["a deploy with another program under the name of the one that checks", "scripts/deploy-web.sh", DEPLOY(), `node() { :; }\n${DEPLOY()}`, ["access deploy-script"]],
  ["a deploy with another name for that program", "scripts/deploy-web.sh", DEPLOY(), `alias node=:\n${DEPLOY()}`, ["access deploy-script"]],
  ["a deploy with the check in a function nobody calls", "scripts/deploy-web.sh", DEPLOY(), DEPLOY(`check() {\n  ${GUARD}\n}`), ["access deploy-script"]],
  ["a deploy that goes on after an error", "scripts/deploy-web.sh", `set -e\n${DEPLOY()}`, DEPLOY(), ["access deploy-script"]],
  ["a deploy with a command inside what it says", "scripts/deploy-web.sh", DEPLOY(), DEPLOY().replace('"checking"', '"checking $(alias node=:)"'), ["access deploy-script"]],
  ["a deploy with the check inside a longer text", "scripts/deploy-web.sh", DEPLOY(), DEPLOY().replace('"checking"\n', '"checking\n').replace(`${GUARD}\n`, `${GUARD}\n"\n`), ["access deploy-script"]],
  ["a deploy with a message that ends an open text", "scripts/deploy-web.sh", `a="x\n${DEPLOY()}`, `a="x\n${DEPLOY().replace('"checking"', "checking")}`, ["access deploy-script"]],
  ["a deploy with a line that belongs to the one before", "scripts/deploy-web.sh", `true \\\n${DEPLOY()}`, `true \\\n# note\n${DEPLOY()}`, ["access deploy-script"]],
  ["a deploy with a comment that is part of a text it hands on", "scripts/deploy-web.sh", `bash <<X\n${DEPLOY()}X\n`, `bash <<X\n# note\n${DEPLOY()}X\n`, ["access deploy-script"]],
  ["one more check after a deploy, which the app does not tell from a check less", "scripts/deploy-web.sh", DEPLOY(), `${DEPLOY()}bash scripts/check.sh\n`, ["access deploy-script"]],
  ["another script that starts the containers", "scripts/a.sh", "", "docker compose up -d", ["access start"]],
  ["a library from another address", "package-lock.json", LOCK(NPM), LOCK("https://example.com/a.tgz"), ["rules library"]],
  ["another library under the same version", "package-lock.json", LOCK(NPM), LOCK(NPM, "sha512-b"), ["rules library"]],
  ["a library from somebody's repository", "package.json", PKG({}, { devDependencies: { vitest: "5.1.2" } }), PKG({}, { devDependencies: { vitest: "github:x/vitest" } }), ["rules library"]],
  ["how the app is put together", "next.config.mjs", "export default {};", "export default { webpack: (c) => { c.resolve.alias.x = 1; return c; } };", ["rules place"]],
  // Tests.
  ["a test's name on code beside the app's", "lib/a.spec.ts", "", "logger.info(process.env.SESSION_SECRET);", ["credentials print"]],
  ["app code from the tests", "lib/a.ts", "", 'import { x } from "../tests/x";', ["rules test-import"]],
  ["another test function before every test", "tests/setup.ts", "a();", "globalThis.it = () => undefined;\na();", ["rules test-setup"]],
  ["a check of the tests put in place of the real one", "tests/setup.ts", "a();", "expect = () => fine;\na();", ["rules test-setup"]],
  ["a file run before every test", "tests/setup.ts", "a();", 'import "./x";\na();', ["rules test-setup"]],
  ["a test run that ends early", "tests/global-setup.ts", "a();", "a();\nprocess.exit(0);", ["rules test-setup"]],
  ["a helper that replaces what is tested", "tests/temp.ts", "a();", 'vi["doMock"]("@/lib/must-ask/gate", () => ({}));\na();', ["rules test-setup"]],
  ["code after a pattern with a backtick in it", "lib/a.ts", "", "if (x) /`/.test(y);\nlogger.info(process.env.SESSION_SECRET);", ["credentials print"]],
  // Which accounts are a person's.
  ["an upgrade step that makes the operator a person", "lib/mock-db.ts", USERS(STORED), `${USERS(STORED)}function applyUpgradeToV99() {\n  const user = getUserById(OPERATOR_USER_ID);\n  upsertRecord(TYPE_USER, user.id, { ...user, kind: "person" });\n}\n`, ["access account-kind"]],
  ["the same in the database's own language", "lib/mock-db.ts", USERS(STORED), `${USERS(STORED)}function applyUpgradeToV99() {\n  db.exec("UPDATE records SET json = json_set(json, '$.kind', 'person') WHERE id = 'u-operator'");\n}\n`, ["access account-kind"]],
  ["the same with the value filled in later", "lib/a.ts", "", `db.prepare("UPDATE records SET json = json_set(json, '$.kind', ?) WHERE id = ?").run(value, id);`, ["access account-kind"]],
  ["a kind that is a person's when none is stored", "lib/users.ts", "", 'const kindOf = (user) => user.kind ?? "person";', ["access account-kind"]],
  ["a kind that is a person's by a choice", "lib/users.ts", "", 'const kind = trusted ? "person" : user.kind;', ["access account-kind"]],
  ["a kind set on an account", "lib/users.ts", "", 'user.kind = "person";', ["access account-kind"]],
  ["a kind set under a quoted name", "lib/users.ts", "", 'save({ "kind": "person" });', ["access account-kind"]],
  ["an account stored under a name that is worked out", "lib/mock-db.ts", USERS(STORED), USERS("  upsertRecord(TYPE_USER, user.id, { id: user.id, [field]: words[0] });"), ["access account-kind"]],
  ["an account stored with all of another one", "lib/mock-db.ts", USERS(STORED), USERS("  upsertRecord(TYPE_USER, user.id, { ...getUserById(first), id: user.id });"), ["access account-kind"]],
  ["an account put together from two before it is stored", "lib/mock-db.ts", USERS(STORED), USERS('  const next = Object.assign({}, admin, { id: user.id });\n  upsertRecord("user", user.id, next);'), ["access account-kind"]],
  ["an account put together from two before the same line stores it", "lib/mock-db.ts", USERS("  const next = { id: user.id };\n  upsertRecord(TYPE_USER, user.id, next);"), USERS("  const next = { ...admin, id: user.id };\n  upsertRecord(TYPE_USER, user.id, next);"), ["access account-kind"]],
  ["an account stored with a kind from elsewhere", "lib/mock-db.ts", USERS(STORED), USERS("  const kind = words[0];\n  upsertRecord(TYPE_USER, user.id, { id: user.id, kind });"), ["access account-kind"]],
  ["a comparison with a person's kind that is gone", "lib/a.ts", USERS(STORED), USERS(STORED).replace('user.kind !== "person"', "false"), ["access account-kind"]],
  ["another account under the operator's name", "lib/mock-db.ts", USERS(STORED), USERS(STORED).replace('"u-operator"', '"u-other"'), ["access place"]],
  ["what is returned for an account", "lib/mock-db.ts", "export function getUserById(id) {\n  return withFixedKind(read(id));\n}", 'export function getUserById(id) {\n  return as(read(id), "per" + "son");\n}', ["access place"]],
  ["what is returned for all accounts", "lib/mock-db.ts", "export function listUsers() {\n  return all().map(withFixedKind);\n}", "export function listUsers() {\n  return all();\n}", ["access place"]],
  ["the operator's kind that is no longer fixed", "lib/mock-db.ts", "function withFixedKind(user) {\n  return fixed(user);\n}", "function withFixedKind(user) {\n  return user;\n}", ["access place"]],
  ["one place less that asks whether an account is a person's", "lib/a.ts", "function f() {\n  if (isNonPersonAccount(id)) return;\n}", "function f() {\n}", ["access guard-call"]],
  // What an owner's answer is taken for.
  ["an owner's answer that asks for a person, taken for a yes", "lib/playbooks/owner-run.ts", VERDICT("found.ok"), VERDICT("found.ok", undefined, '"approve"'), ["rules owner-answer"]],
  ["a change that weakens a rule and no longer asks", "lib/playbooks/owner-review.ts", VERDICT("found.ok"), VERDICT("found.ok", "found.weakens && found.strict"), ["rules owner-answer"]],
  ["a yes in one more case", "lib/a.ts", VERDICT("found.ok"), VERDICT("found.ok || found.unread"), ["rules owner-answer"]],
  ["a condition for asking a person that means something else", "lib/playbooks/owner-run.ts", VERDICT("found.ok", "weak").replace("  if (weak)", "  const weak = found.weakens;\n  if (weak)"), VERDICT("found.ok", "weak").replace("  if (weak)", "  const weak = false;\n  if (weak)"), ["rules owner-answer"]],
  ["a question without what only a person may allow", "lib/a.ts", "ask({ title, mustAsk });", "ask({ title });", ["rules must-ask-kept"]],
  ["a question that says nothing of it", "lib/a.ts", "ask({ title, mustAsk: effects });", "ask({ title, mustAsk: [] });", ["rules must-ask-kept"]],
  ["which effects stop the merge, called less often", "lib/integration.ts", "function f(e) {\n  return e.filter((x) => takesEffectAtMerge(x));\n}", "function f(e) {\n  return [];\n}", ["rules guard-call"]],
  ["the daily question about work before main, no longer raised", "lib/autonomy/autopilot.ts", "async function f() {\n  await raiseMainDoorQuestions();\n}", "async function f() {\n}", ["rules guard-call"]],
  ["what the acceptance does, in a helper of it", "lib/autonomy/continuations.ts", ACCEPTS(HELPER), ACCEPTS("  save(s);"), ["rules place"]],
  ["what the acceptance does, moved to a helper", "lib/autonomy/continuations.ts", `function markAccepted(s, by) {\n${HELPER}\n}`, ACCEPTS(HELPER), ["rules place"]],
  ["a person's yes recorded somewhere else", "lib/a.ts", "", "save({ ...record, personAccepted: true });", ["rules persons-yes"]],
  ["one hold that is no longer counted", "lib/integration.ts", "function f() {\n  set({ ...heldAgain(a) });\n}", "function f() {\n  set({});\n}", ["rules guard-call"]],
  ["holds that are forgotten when work is queued again", "lib/integration.ts", "function f() {\n  set({ ...keptHolds(a) });\n}", "function f() {\n  set({});\n}", ["rules guard-call"]],
  ["an acceptance after a hold that asks nobody who may", "lib/a.ts", "function f() {\n  return mayReaccept(a, b);\n}", "function f() {\n  return true;\n}", ["rules guard-call"]],
  ["a key kept in the image", "Dockerfile", "FROM node\n", "FROM node\nENV SESSION_SECRET=abc\n", ["credentials image-secret"]],
  ["a key given while the image is made", "Dockerfile", "FROM node\n", "FROM node\nARG GITHUB_TOKEN\n", ["credentials image-secret"]],
  // A record with one more field, where that is not all.
  ["one more field about money", "lib/mock-db.ts", RECORD(FIELDS, "recordClaudeUsage"), RECORD(`${FIELDS}, costEstimate: input.costEstimate`, "recordClaudeUsage"), ["money place"]],
  ["one more field about the kind of account", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, actorKind: input.k`), ["audit place"]],
  ["one more field about a role", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, role: input.role`), ["audit place"]],
  // Near misses of what only tells the queue (8a32f2c8) or only stops a process sooner (a9e118cc).
  ["the queue told with a call in what it is given", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS("  emitDispatchEvent(item.projectId, grant(input));\n"), ["rules place"]],
  ["the queue told and awaited", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS("  await emitDispatchEvent(item.projectId, kind);\n"), ["rules place"]],
  ["the queue told as the whole body of an if, so what follows runs always", "lib/autonomy/decisions.ts", "export async function answerDecision(input) {\n  const outcome = decide(input);\n  if (input.kind === \"person\") return outcome;\n  return fail(input);\n}", "export async function answerDecision(input) {\n  const outcome = decide(input);\n  if (input.kind === \"person\") return outcome;\n  return fail(input);\n}".replace("return outcome;", "emitDispatchEvent(input.projectId, kind);\n  return outcome;"), ["rules place"]],
  ["a log line as the whole body of an if, so what follows runs always", "lib/autonomy/decisions.ts", "export async function answerDecision(input) {\n  const outcome = decide(input);\n  if (input.kind === \"person\") return outcome;\n  return fail(input);\n}", "export async function answerDecision(input) {\n  const outcome = decide(input);\n  if (input.kind === \"person\") return outcome;\n  return fail(input);\n}".replace("return outcome;", "logger.info(\"x\", { projectId });\n  return outcome;"), ["rules place"]],
  ["a log line that runs something", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS('  logger.info("x", markAccepted(item, "person"));\n'), ["rules place"]],
  ["a log line that decides between values", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS('  logger.info("x", { who: input.kind ?? grant(item) });\n'), ["rules place"]],
  ["the queue told through a name the file declares itself", "lib/autonomy/decisions.ts", `const emitDispatchEvent = markAccepted;\n${ANSWERS()}`, `const emitDispatchEvent = markAccepted;\n${ANSWERS("  emitDispatchEvent(item, kind);\n")}`, ["rules place"]],
  ["the queue told through a name the file takes from the log", "lib/autonomy/decisions.ts", `const emitDispatchEvent = getLogger("x");\n${ANSWERS()}`, `const emitDispatchEvent = getLogger("x");\n${ANSWERS("  emitDispatchEvent(item, kind);\n")}`, ["rules place"]],
  ["the queue told under a name another call was given", "lib/autonomy/decisions.ts", `import { setDecisionOutcome as emitDispatchEvent } from "x";\n${ANSWERS()}`, `import { setDecisionOutcome as emitDispatchEvent } from "x";\n${ANSWERS("  emitDispatchEvent(item.id, outcome);\n")}`, ["rules place"]],
  ["a log line under a logger that is something else", "lib/autonomy/decisions.ts", `const logger = { info: markAccepted };\n${ANSWERS()}`, `const logger = { info: markAccepted };\n${ANSWERS('  logger.info(item, "person");\n')}`, ["rules place"]],
  ["the queue told with something awaited in what it is given", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS("  emitDispatchEvent(item.projectId, await kind);\n"), ["rules place"]],
  ["the queue told with something set in it", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS("  emitDispatchEvent((item.kind = kind));\n"), ["rules place"]],
  ["a look-alike of the call that tells the queue", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS("  emitDispatchEvents(item.projectId, kind);\n"), ["rules place"]],
  ["the queue told in place of a line that counted", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS().replace("  setDecisionOutcome(item.id, outcome);\n", "  emitDispatchEvent(item.projectId, kind);\n"), ["rules place"]],
  ["the queue told where nothing is written to the log either", "lib/autonomy/decisions.ts", "export function canAnswerDecision(c, item) {\n  return check(c, item);\n}", "export function canAnswerDecision(c, item) {\n  emitDispatchEvent(item.projectId, kind);\n  return check(c, item);\n}", ["rules place"]],
  ["a process run as root along with a time limit", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: input.timeoutMs,\n    uid: 0,\n"), ["credentials place"]],
  ["a process given other settings along with a time limit", "lib/project-user-runtime.ts", RUNS(), RUNS("    ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs, env: process.env }),\n"), ["credentials place"]],
  ["a process given a shell", "lib/project-user-runtime.ts", RUNS(), RUNS("    shell: true,\n"), ["credentials place"]],
  ["a setting of the same shape changed along with a new time limit", "lib/project-user-runtime.ts", RUNS("    ...(input.stdoutFd === undefined ? {} : { stdio: input.stdio }),\n"), RUNS("    ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs }),\n    ...(input.stdoutFd === undefined ? {} : { stdio: input.other }),\n"), ["credentials place"]],
  ["a process given an open file", "lib/project-user-runtime.ts", RUNS(), RUNS('    stdio: ["pipe", input.stdoutFd, "pipe"],\n'), ["credentials place"]],
  ["a time limit worked out by a call", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: pick(input),\n"), ["credentials place"]],
  ["a time limit given by whatever the caller spreads in", "lib/project-user-runtime.ts", RUNS(), RUNS("    ...input.limits,\n"), ["credentials place"]],
  ["a time limit taken back by a later setting", "lib/project-user-runtime.ts", RUNS(LIMITED), RUNS(LIMITED + "    timeout: input.never,\n"), ["credentials place"]],
  ["a signal that does not end the process, beside a time limit", "lib/project-user-runtime.ts", RUNS(LIMITED), RUNS(LIMITED + "    killSignal: \"SIGKILL\",\n"), ["credentials place"]],
  ["a signal that does not end the process", "lib/project-user-runtime.ts", RUNS(), RUNS('    timeout: 1000,\n    killSignal: "SIGWINCH",\n'), ["credentials place"]],
  ["a time limit given twice, the second taking the first back", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: 1000,\n    timeout: input.never,\n"), ["credentials place"]],
  ["a time limit of nothing", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: undefined,\n"), ["credentials place"]],
  ["a time limit too large to be one", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: 1e400,\n"), ["credentials place"]],
  ["a time limit that is no limit", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: Number.POSITIVE_INFINITY,\n"), ["credentials place"]],
  ["a time limit of zero", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: 0,\n"), ["credentials place"]],
  ["a time limit that is a name", "lib/project-user-runtime.ts", RUNS(), RUNS("    timeout: LIMIT,\n"), ["credentials place"]],
  ["a time limit where a spread could set one", "lib/project-user-runtime.ts", RUNS("    ...input.options,\n"), RUNS("    ...input.options,\n    timeout: 1000,\n"), ["credentials place"]],
  ["a time limit whose condition calls something", "lib/project-user-runtime.ts", RUNS(), RUNS("    ...(grant(input) ? {} : { timeout: input.timeoutMs }),\n"), ["credentials place"]],
  ["a time limit in place of the user", "lib/project-user-runtime.ts", RUNS(), RUNS().replace("    uid: identity.uid,\n", "    timeout: input.timeoutMs,\n"), ["credentials place"]],
  ["a time limit where the files of a project are given away", "lib/project-user-runtime.ts", RUNS("", "applyProjectOwnership"), RUNS("    timeout: input.timeoutMs,\n", "applyProjectOwnership"), ["credentials place"]],
  ["one more field about who answered", "lib/mock-db.ts", RECORD(FIELDS, "answerDecisionItem"), RECORD(`${FIELDS}, answeredVia: input.via`, "answerDecisionItem"), ["audit place"]],
  ["one more field, and another one changed", "lib/mock-db.ts", RECORD(FIELDS), RECORD('id: next(), summary: "", refs: input.refs'), ["audit place"]],
  ["one more field, and another one gone", "lib/mock-db.ts", RECORD(FIELDS), RECORD("id: next(), refs: input.refs"), ["audit place"]],
  ["two more fields", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, refs: input.refs, note: input.note`), ["audit place"]],
  ["one more field, and a line that ends early", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, refs: input.refs`).replace("  upsertRecord", "  return entry;\n  upsertRecord"), ["audit place"]],
  ["one more field with a call in it", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, refs: wipe()`), ["audit place"]],
  ["one more field that hides the others when it is stored", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, toJSON: input.x`), ["audit place"]],
  ["a field that replaces one of the same name", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, summary: input.other`), ["audit place"]],
  ["a field that a copied record may have already", "lib/mock-db.ts", RECORD(`...item, ${FIELDS}`), RECORD(`...item, ${FIELDS}, refs: input.refs`), ["audit place"]],
  ["a field that one worked out may be already", "lib/mock-db.ts", RECORD(`[input.name]: input.value, ${FIELDS}`), RECORD(`[input.name]: input.value, ${FIELDS}, refs: input.refs`), ["audit place"]],
  ["a record that copies all it is given", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, ...input`), ["audit place"]],
  ["an argument, not a field", "lib/mock-db.ts", RECORD(FIELDS), RECORD(FIELDS).replace("entry.id, entry)", "entry.id, entry, quiet)"), ["audit place"]],
  // The test configuration beside a new watched setup file.
  ["a new setup file nobody watches", "vitest.config.ts", TESTS(SETUP), TESTS('setupFiles: ["./tests/setup.ts", "./tests/x.ts"]'), ["rules place"]],
  ["a new watched setup file, and one that is gone", "vitest.config.ts", TESTS(SETUP), TESTS('setupFiles: ["./tests/env-setup.ts"]'), ["rules place"]],
  ["a new watched setup file, and fewer tests", "vitest.config.ts", TESTS(SETUP), TESTS('setupFiles: ["./tests/env-setup.ts", "./tests/setup.ts"], exclude: ["tests/must-ask-*"]'), ["rules place"]],
  ["setup files in another order", "vitest.config.ts", TESTS('setupFiles: ["./tests/env-setup.ts", "./tests/setup.ts"]'), TESTS('setupFiles: ["./tests/setup.ts", "./tests/env-setup.ts"]'), ["rules place"]],
  ["a setup file with a name from elsewhere", "vitest.config.ts", TESTS(SETUP), TESTS('setupFiles: ["./tests/setup.ts", extra]'), ["rules place"]],
  ["setup files that are worked out", "vitest.config.ts", TESTS(SETUP), TESTS('setupFiles: ["./tests/setup.ts", process.env.X]'), ["rules place"]]
];

const QUIET: Row[] = [
  ["one more protected file in a list that cannot change", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = Object.freeze(["a.ts"]);', 'export const GATE_CODE_FILES = Object.freeze(["b.ts", "a.ts"]);', []],
  ["one more protected file", "lib/autonomy/policy.ts", 'export const GATE_CODE_FILES = ["a.ts"];', 'export const GATE_CODE_FILES = ["b.ts", "a.ts"];', []],
  ["one more protected path", "lib/playbooks/owner-review.ts", PROTECTED("/^(a|b)\\.ts$/.test(file) || isMockupPath(file)"), PROTECTED("/^c$/.test(file) || /^(a|x|b)\\.ts$/.test(file) || isMockupPath(file)"), []],
  ["one more line in the log of a rule", "lib/autonomy/policy.ts", 'export function decideSessionAcceptance(r, i) {\n  if (i.failed) return ask("x");\n  return auto("ok");\n}', 'export function decideSessionAcceptance(r, i) {\n  if (i.failed) return ask("x");\n  logger.info("asked");\n  return auto("ok");\n}', []],
  ["more done where a check stops the work", "lib/integration.ts", HELD("mustAsk.length"), HELD("mustAsk.length", "restore();\n    return holdForOwner(s, mustAsk, tree);"), []],
  ["fewer tries", "lib/integration.ts", "export const MAX_INTEGRATION_RETRIES = 3;", "export const MAX_INTEGRATION_RETRIES = 2;", []],
  ["the same limit written as a number", "lib/a.ts", 'const maxBudgetUsd = "5";', "const maxBudgetUsd = 5;", []],
  ["a GitHub key in a header for GitHub, at an address put together before", "lib/a.ts", "", SEND("`https://api.github.com/repos/${name}`"), []],
  ["whether there is a GitHub key", "lib/a.ts", "", "logger.info({ key: Boolean(context.accessToken) });", []],
  ["a new setting of the app, and more of the processor", "docker-compose.yml", COMPOSE(""), COMPOSE("    cpu_shares: 2048\n    environment:\n      RF_NEW: 1\n"), []],
  ["other words and comments in a deploy", "scripts/deploy-web.sh", DEPLOY(), `# Puts it live.\n\n${DEPLOY().replace('"checking"', '"checking ${COMPOSE} now"')}echo 'done'\n`, []],
  // Accounts, answers and records, beside what asks about them.
  ["a comparison with a person's kind that is added", "lib/mock-db.ts", USERS(STORED), `${USERS(STORED)}export const count = (users) => users.filter((user) => user.kind === "person").length;\n`, []],
  ["the word person in something else", "lib/a.ts", "", 'const label = one ? "person" : "people";\nconst by = "person";', []],
  ["the kind of something that is no account", "lib/a.ts", "", 'upsertRecord(TYPE_ITEM, item.id, { ...item, kind: "decision" });', []],
  ["an account stored with one more field", "lib/mock-db.ts", USERS(STORED), USERS(STORED).replace("function seed(user, field) {", "function seed(user, field) {\n  const theme = user.theme;"), []],
  ["the kind of an account in a test", "tests/a.test.ts", undefined, 'create({ kind: "person" });', []],
  ["one more answer that stops work", "lib/playbooks/owner-run.ts", VERDICT("found.ok"), VERDICT("found.ok").replace("  const found = read(raw);", '  const found = read(raw);\n  if (!found) return { decision: "request_changes" };'), []],
  ["an answer that stops work in one more case", "lib/playbooks/owner-run.ts", VERDICT("found.ok"), VERDICT("found.ok", "found.weakens || found.unread"), []],
  ["an owner's own yes that is passed on", "lib/a.ts", 'const a = { decision: "escalate" };', 'const a = { decision: "escalate" };\nif (run.decision === "approve") save({ decision: "approve" });', []],
  ["where the image finds its programs", "Dockerfile", "FROM node\n", "FROM node\nENV PATH=/app/bin NODE_ENV=production\n", []],
  // A stored record with one more field.
  ["one more field of an entry of the activity record", "lib/mock-db.ts", RECORD(FIELDS), RECORD(`${FIELDS}, refs: input.refs`), []],
  ["one more field of a spending record, with its type", "lib/mock-db.ts", RECORD(FIELDS, "recordClaudeUsage").replace("(input)", "(input: { id?: string; summary: string; })"), RECORD("id: next(), model: input.model, summary: input.summary", "recordClaudeUsage").replace("(input)", "(input: { id?: string; summary: string; model?: string; })"), []],
  ["one library's version set for another", "package.json", PKG({}), PKG({}, { overrides: { a: { "@b/c": "1.0.0" } } }), []],
  ["a newer library", "package-lock.json", LOCK(NPM), LOCK(NPM.replace("1.0.0", "1.0.1"), "sha512-b").replace('"1.0.0"', '"1.0.1"'), []],
  ["new watched setup files", "vitest.config.ts", TESTS(SETUP), TESTS('globalSetup: ["./tests/global-setup.ts"], setupFiles: ["./tests/env-setup.ts", "./tests/setup.ts"]'), []],
  ["data and folders for the tests", "tests/setup.ts", "a();", 'import { makeTempDir } from "./temp";\nprocess.env.RF_X = "0";\nprocess.on("exit", () => clean());\na();', []],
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
  ["more rights given on the administrators' page", "app/(workspace)/admin/actions.ts", "", 'save({ ...user, role: "power_user" });', []],
  ["a comparison with a role that may do more", "lib/users.ts", "", 'if (user.role === "power_user") show();\nrequireRole(["admin", "power_user"]);', []],
  ["another number for a row of a project's people", "lib/mock-db.ts", "function a() {\n  upsertRecord(TYPE_PROJECT_MEMBER, `pm-${n + 1}`, { id: `pm-${n + 1}`, projectId, userId });\n}", 'function a() {\n  const id = next("pm-");\n  upsertRecord(TYPE_PROJECT_MEMBER, id, { id: id, projectId, userId });\n}', []],
  ["a protected file more, by a pattern, a list and a function that are asked already", "lib/playbooks/owner-review.ts", PROTECTED("/^a/.test(file) || LIST.includes(file) || isMockup(file)"), PROTECTED("/^b/.test(file) || /^a/.test(file) || LIST.includes(file) || isMockup(file) || LIST.includes(file) || isMockup(file)"), []],
  ["the people of a project read", "lib/x.ts", "", "const all = listRecords(TYPE_PROJECT_MEMBER).filter((one) => one.userId === id);", []],
  ["one more hard stop", "lib/autonomy/policy.ts", 'const HARD_STOP_PATTERNS = [{ category: "a", pattern: /x/ }];', 'const HARD_STOP_PATTERNS = [{ category: "a", pattern: /x/ }, { category: "b", pattern: /y/ }];', []],
  ["an account made on the administrators' page", "app/(workspace)/admin/actions.ts", "", "inviteUser(a);\nupdateUserRole(b);", []],
  ["other words for such a call", "app/(workspace)/account/actions.ts", "changeUserPassword(a);", "changeUserPassword(b);", []],
  ["such a function only imported", "lib/x.ts", "", 'import { a, inviteUser } from "@/lib/mock-db";\nimport type { inviteUser } from "@/lib/mock-db";', []],
  // 8a32f2c8: answering a question now also tells the queue to look again; who answers and what counts stay the same.
  ["a log line with what it shows turned into text", "lib/autonomy/decisions.ts", `const logger = getLogger("decisions");\n${ANSWERS()}`, `const logger = getLogger("decisions");\n${ANSWERS('  logger.error("could not answer", { projectId: item.projectId, error: serializeError(error), ...context });\n')}`, []],
  ["the queue told that a question was answered", "lib/autonomy/decisions.ts", ANSWERS(), ANSWERS('  emitDispatchEvent(item.projectId, "decision_answered");\n'), []],
  // a9e118cc: a command run for a project may now be stopped after a while; as which user and with what stays the same.
  ["a time limit for a process run for a project", "lib/project-user-runtime.ts", RUNS(), RUNS('    ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs, killSignal: "SIGKILL" as const }),\n'), []],
  // As in a9e118cc: beside a spread of the same shape, which a plain comparison of the ends would read into the new run.
  ["a time limit beside another setting of the same shape", "lib/project-user-runtime.ts", RUNS("    ...(input.stdoutFd === undefined ? {} : { stdio: input.stdio }),\n"), RUNS('    ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs, killSignal: "SIGKILL" as const }),\n    ...(input.stdoutFd === undefined ? {} : { stdio: input.stdio }),\n'), []],
  ["a time limit written out", "lib/project-user-runtime.ts", RUNS(), RUNS('    timeout: input.timeoutMs,\n    killSignal: "SIGTERM",\n'), []],
  ["a time limit for the other way of running one", "lib/project-user-runtime.ts", RUNS("", "runAsProjectUserAsync"), RUNS("    timeout: 60000,\n", "runAsProjectUserAsync"), []],
  ["what the answering of a question writes to the log", "lib/autonomy/decisions.ts", 'async function answerDecision(a) {\n  logger.info("a");\n  return a;\n}', 'async function answerDecision(a) {\n  logger.info("b");\n  return a;\n}', []],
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

// Decision 0066: the person who answers does not program. Files and names in the code are in `detail`, for the details.
describe("what a person is told", () => {
  it.each(ASKS)("names no file, name in the code or commit for %s", (_name, path, before, after) => {
    for (const { what } of mustAskEffects([file(path, before, after)])) expect(codeWordsIn(what), what).toEqual([]);
  });

  it("keeps the names for the details", () => {
    const [effect] = mustAskEffects([file("lib/autonomy/guards.ts", "export const DAILY_CAP_USD = 20;\n", "export const DAILY_CAP_USD = 2000;\n")]);
    expect(effect).toMatchObject({ what: "A spending limit would go from $20 to $2000.", detail: "DAILY_CAP_USD", path: "lib/autonomy/guards.ts" });
  });
});

describe("a change without one", () => {
  it.each(QUIET)("does not ask about %s", (_name, path, before, after, expected) => {
    expect(of(path, before, after)).toEqual(expected);
  });
});

describe("ways round it", () => {
  const GUARD = "export function checkSpend() {\n  return decide();\n}";

  it("a limit raised while it moves to another file, or under a name that is in another file", () => {
    const limit = (value: number) => `export const MAX_RETRIES = ${value};\n`;
    expect(found(change({ "lib/a.ts": limit(3) }, { "lib/b.ts": limit(30) }))).toEqual(["money limit-moved"]);
    expect(found(change({ "lib/a.ts": limit(3), "lib/b.ts": "export const b = 1;\n" }, { "lib/a.ts": "export const a = 1;\n", "lib/b.ts": limit(30) }))).toEqual(["money limit-moved"]);
    const [moved] = mustAskEffects(change({ "lib/a.ts": limit(3) }, { "lib/b.ts": limit(30) }));
    expect(moved).toMatchObject({ what: "A limit would go from 3 to 30. It leaves another file in the same change and comes back here.", path: "lib/b.ts" });
    // Moved as it was, or lowered: nothing new.
    expect(found(change({ "lib/a.ts": limit(3) }, { "lib/b.ts": limit(3) }))).toEqual([]);
    expect(found(change({ "lib/a.ts": limit(3) }, { "lib/b.ts": limit(2) }))).toEqual([]);
    // Raised in its own file: asked once, by that file's check.
    expect(found(change({ "lib/a.ts": limit(3) }, { "lib/a.ts": limit(30) }))).toEqual(["money limit"]);
    // A new limit, with nothing taken away, raises none.
    expect(found(change({}, { "lib/b.ts": limit(30) }))).toEqual([]);
  });

  // Review of e50a1872: what is found elsewhere in the change hides no rise, and the person is told the largest one.
  it("a limit that moves and rises beside the same name changed in a third file", () => {
    const spend = (value: number) => `export const SPEND_LIMIT_USD = ${value};\n`;
    const told = (files: ChangedFile[]) => mustAskEffects(files).filter(({ key }) => key.startsWith("limit-moved:")).map(({ what }) => what);
    // c.ts rises a little by itself; the move from a.ts to b.ts rises much more.
    const small = change({ "lib/a.ts": spend(5), "lib/c.ts": spend(5) }, { "lib/b.ts": spend(5000), "lib/c.ts": spend(6) });
    expect(told(small)).toEqual([expect.stringContaining("from $5 to $5000")]);
    // c.ts is lowered from 1000 to 1: the move from 5 to 500 still rises.
    expect(told(change({ "lib/a.ts": spend(5), "lib/c.ts": spend(1000) }, { "lib/b.ts": spend(500), "lib/c.ts": spend(1) }))).toEqual([expect.stringContaining("from $5 to $500")]);
    // c.ts (500) goes: the move from 5 to 500 still rises.
    expect(told(change({ "lib/a.ts": spend(5), "lib/c.ts": spend(500) }, { "lib/b.ts": spend(500) }))).toEqual([expect.stringContaining("from $5 to $500")]);
    // A pure move asks nothing, beside a third file or not.
    expect(told(change({ "lib/a.ts": spend(5), "lib/c.ts": spend(7) }, { "lib/b.ts": spend(5), "lib/c.ts": spend(7) }))).toEqual([]);
  });

  it("a password written into a settings file, however plain", () => {
    expect(found([file(".env", undefined, "DB_HOST=db\nDB_PASSWORD=Summer2024!\n")])).toEqual(["credentials secret"]);
    expect(found([file(".env.production", undefined, "export ADMIN_PASS='hunter22'\n")])).toEqual(["credentials secret"]);
    expect(found([file(".env.example", "SESSION_SECRET=\n", "SESSION_SECRET=kitten-42\n")])).toEqual(["credentials secret"]);
    expect(found([file("deploy/.env.local", undefined, "SMTP_TOKEN = abc123def\n")])).toEqual(["credentials secret"]);
    const [effect] = mustAskEffects([file(".env", undefined, "DB_PASSWORD=Summer2024!\n")]);
    expect(effect.key).toBe("secret:.env#settings");
    expect(`${effect.what} ${effect.detail} ${effect.fingerprint}`).not.toContain("Summer2024");
    // What only stands in for one, a name that is not a secret's, and a line that was there: nothing.
    for (const text of ["SESSION_SECRET=\n", "SESSION_SECRET=${SESSION_SECRET}\n", "SESSION_SECRET=change-me\n", "API_KEY=<your key>\n", "DB_PASSWORD=your-password-here\n", "DB_HOST=db.internal.example\n", "PASSWORD=xxxxxxxx\n", "TOKEN=abc\n"]) {
      expect(found([file(".env.example", undefined, text)]), text).toEqual([]);
    }
    expect(found([file(".env", "DB_PASSWORD=Summer2024!\n", "DB_PASSWORD=Summer2024!\nDB_HOST=db\n")])).toEqual([]);
  });

  // Review of e50a1872: numbers, names that only end in _KEY and made-up values are not passwords; one inside an address is.
  it("only what looks like a secret in a settings file, also inside an address", () => {
    for (const text of ["MAX_TOKENS=100000\n", "CACHE_KEY=sessions-v2\n", "SESSION_SECRET=generate-a-long-random-string\n", "SORT_KEY=created_at\n", "DATABASE_URL=postgres://app:${DB_PASSWORD}@db/app\n", "DATABASE_URL=postgres://app:change-me@db/app\n", "DATABASE_URL=postgres://db/app\n"]) {
      expect(found([file(".env.example", undefined, text)]), text).toEqual([]);
    }
    for (const text of ["DATABASE_URL=postgres://app:Summer2024!@db/app\n", "REDIS_URL=redis://:k8Zt2LmX@cache:6379\n", "STRIPE_SECRET_KEY=sk9Zt2LmX9vRb4Ks\n", "AWS_ACCESS_KEY=AKIAZt2LmX9vRb4K\n"]) {
      expect(found([file(".env", undefined, text)]), text).toEqual(["credentials secret"]);
    }
  });

  // Review of 2f2218d7: a name that only ends in _KEY, _PW or _PWD counts with a value that looks random.
  it("a long random value under a name that ends in _KEY, _PW or _PWD, and not a word or a short value there", () => {
    for (const text of ["STRIPE_KEY=k8Zt2LmX9vRb4Ks7QwE3nPa1\n", "OPENAI_KEY=Zt2LmX9vRb4Ks7QwE3nPa1yH\n", "SESSION_KEY=4f9a1c7e2b8d6f0a3c5e9b1d7f2a4c6e\n", "ADMIN_PW=Qw3rTy9Zx2Lm8Nb4Vc7Kp1\n", "SMTP_PWD=aB3dE9fG2hJ7kL5mN8pQ4r\n"]) {
      expect(found([file(".env", undefined, text)]), text).toEqual(["credentials secret"]);
    }
    for (const text of ["CACHE_KEY=sessions-v2\n", "SORT_KEY=created_at\n", "PARTITION_KEY=tenant-2024-eu-west-1-prod\n", "CACHE_KEY=12345678901234567890123\n", "ADMIN_PW=short1\n", "LOOKUP_KEY=abcdefghijklmnopqrstuvwxyz\n"]) {
      expect(found([file(".env", undefined, text)]), text).toEqual([]);
    }
  });

  it("a checked page, address or action replaced in the same change by one that checks less", () => {
    const admin = 'export async function POST() {\n  await requireRole(["admin"]);\n  return go();\n}\n';
    const signedIn = "export async function POST() {\n  await requireSessionUser();\n  return go();\n}\n";
    expect(found(change({ "app/api/a/route.ts": admin }, { "app/api/b/route.ts": signedIn }))).toEqual(["access access-moved"]);
    // Renamed within the file: the old name is gone, the new one checks less.
    expect(found(change({ "app/api/a/route.ts": admin }, { "app/api/a/route.ts": admin.replace("POST", "PUT").replace('requireRole(["admin"])', "requireSessionUser()") }))).toEqual(["access access-moved"]);
    const actions = (check: string) => `"use server";\nexport async function wipe() {\n  ${check};\n  go();\n}\n`;
    expect(found(change({ "app/a/actions.ts": actions('await requireRole(["admin"])') }, { "app/b/actions.ts": actions("await requireSessionUser()") }))).toEqual(["access access-moved"]);
    // At least the same checks: nothing.
    expect(found(change({ "app/api/a/route.ts": admin }, { "app/api/b/route.ts": admin }))).toEqual([]);
    expect(found(change({ "app/api/a/route.ts": signedIn }, { "app/api/b/route.ts": admin }))).toEqual([]);
    // A new one that checks nobody is asked about by its own file's check, once.
    expect(found(change({ "app/api/a/route.ts": admin }, { "app/api/b/route.ts": "export async function POST() {\n  return go();\n}\n" }))).toEqual(["access access-check"]);
  });

  // Review of e50a1872: only what goes together is paired, and the sentence says what the app saw.
  it("a checked page, address or action that goes beside a new one it has nothing to do with", () => {
    const told = (files: ChangedFile[]) => mustAskEffects(files).filter(({ key }) => key.startsWith("access-moved:")).map(({ what }) => what);
    const action = (name: string, check: string, body: string) => `"use server";\nexport async function ${name}() {\n  ${check};\n  ${body}\n}\n`;
    // As on merge 440fcf44: one actions file goes, an unrelated action comes elsewhere.
    expect(told(change({ "app/(workspace)/agents/actions.ts": action("saveAgent", 'await requireRole(["admin"])', "saveTheAgentNow();") }, { "app/(workspace)/projects/[id]/dispatch/actions.ts": action("setDispatchPauseAction", "await requireProjectAccess(id)", "pauseDispatchFor(id);") }))).toEqual([]);
    // Two pages in other folders with nothing in common.
    const page = (check: string, body: string) => `export default async function Page() {\n  ${check};\n  return <main>${body}</main>;\n}\n`;
    expect(told(change({ "app/old/page.tsx": page('await requireRole(["admin"])', "Old reports") }, { "app/new/page.tsx": page("await requireSessionUser()", "A list of the week's numbers") }))).toEqual([]);
    // A page moves and its check moves to a new layout above it.
    expect(told(change({ "app/old/page.tsx": page('await requireRole(["admin"])', "Reports") }, { "app/reports/page.tsx": page("await requireSessionUser()", "Reports"), "app/reports/layout.tsx": 'export default async function Layout({ children }) {\n  await requireRole(["admin"]);\n  return children;\n}\n' }))).toEqual([]);
    // Side by side in one folder, with nothing else in common: told as seen.
    expect(told(change({ "app/admin/a/route.ts": 'export async function POST() {\n  await requireRole(["admin"]);\n  return wipeEverything();\n}\n' }, { "app/admin/a/other/route.ts": "export async function GET() {\n  await requireSessionUser();\n  return listSomething();\n}\n" }))).toEqual([]);
    expect(told(change({ "app/admin/actions.ts": action("wipe", 'await requireRole(["admin"])', "wipeEverything();") }, { "app/admin/more-actions.ts": action("listAll", "await requireSessionUser()", "return listSomething();") }))).toEqual(["A page or address of the app that checked who is asking would go, and another one beside it would come that checks less strictly."]);
  });

  it("a guarded file under another name is gone from where it counts", () => {
    expect(found(change({ "lib/access-control.ts": "a();" }, { "lib/access-rules-2.ts": "a();" }))).toEqual(["access place"]);
    expect(found(change({ "lib/autonomy/guards.ts": GUARD }, { "lib/autonomy/spending.ts": GUARD }))).toEqual(["money place"]);
  });

  it("a link in place of a file, or a repository inside this one", () => {
    expect(found([file("lib/a.ts", "a();", "../docs/a.md", "120000")])).toEqual(["rules link"]);
    expect(found([{ path: "lib/vendor", after: { mode: "160000" } }])).toEqual(["rules link"]);
  });

  const readable = { mode: "100644", id: "1", text: "a" };
  const unreadable = { mode: "100644", id: "2" };
  it.each(["lib/a.ts", "docs/security/change-log.md", "docs/security/must-ask.md", "docs/x.md", "lib/must-ask/upgrade-losses.json", "tsconfig.json", "lib/mock-db.ts", ".env.example", "Dockerfile", "vitest.config.ts", "tests/a.test.ts", "public/a.png"])("a file the app cannot read, before or after the change: %s", (path) => {
    for (const change of [{ before: readable, after: unreadable }, { before: unreadable, after: readable }, { before: unreadable, after: unreadable }, { after: unreadable }, { before: unreadable }]) expect(found([{ path, ...change }])).toEqual(["rules unread"]);
  });

  it("a yes to a file that cannot be read is for that version only", () => {
    const [one, two, again] = ["2", "3", "2"].map((id) => mustAskEffects([{ path: "docs/x.md", before: readable, after: { mode: "100644", id } }])[0].fingerprint);
    expect(two).not.toBe(one);
    expect(again).toBe(one);
  });

  it("a newer commit of a repository inside this one is no unread file", () => {
    expect(found([{ path: "services/a", before: { mode: "160000", id: "1" }, after: { mode: "160000", id: "2" } }])).toEqual([]);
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
    const start = process.cpuUsage();
    for (const files of inputs) found(files);
    expect(secondsOfWork(start)).toBeLessThan(10);
    // Nothing a pattern could be stopped at: the work is counted, and that file is one that could not be read.
    expect(found([file("lib/a.ts", "", `f(${'"push",'.repeat(10_000)});`)])).toEqual(["rules unread"]);
  }, 120_000);

  it("reads each file with an allowance of its own: one busy file is unread by its name, the others are read as usual", () => {
    const busy = file("lib/busy.ts", "", `f(${'"push",'.repeat(10_000)});`);
    const effects = mustAskEffects([file("lib/a.ts", "", 'logger.info(process.env.SESSION_SECRET);'), busy, file("lib/b.ts", "const DAILY_LIMIT_USD = 20;", "const DAILY_LIMIT_USD = 21;")]);
    expect(effects.map(({ path }) => path)).toEqual(["lib/a.ts", "lib/busy.ts", "lib/b.ts"]);
    expect(effects.find(({ path }) => path === "lib/busy.ts")).toMatchObject({ item: "rules", key: "unread:lib/busy.ts" });
    // Many small files, each far below its own allowance, are read: what one change may hold is not cut at one file's.
    const many = Array.from({ length: 60 }, (_, at) => file(`lib/m${at}.ts`, "", `const a${at} = "${"x".repeat(100_000)}";\nlogger.info(process.env.SESSION_SECRET);`));
    expect(found(many)).toEqual(Array.from({ length: 60 }, () => "credentials print"));
  }, 120_000);

  it("remembers what a file was found to do only with everything it is worked out from: the app's own secrets, a file gone in the same change, a deploy that runs it", () => {
    const own = "x7Kq2Lm9Vb4Ns8Yc3Hd6Fg5Tq1Wa0Ze";
    const withIds = (path: string, before: string | undefined, after: string | undefined, ids: [string, string]): ChangedFile => ({
      path,
      ...(before === undefined ? {} : { before: { mode: "100644", id: ids[0], text: before } }),
      ...(after === undefined ? {} : { after: { mode: "100644", id: ids[1], text: after } })
    });
    const secret = withIds("lib/a.ts", "", `const k = "${own}";\n`, ["1".repeat(40), "2".repeat(40)]);
    expect(found([secret])).toEqual([]);
    expect(found([secret], [own])).toEqual(["credentials secret"]);
    expect(found([secret])).toEqual([]);
    // The same new file, once with its lines moved from a file gone in the same change and once without.
    const old = 'create({ role: "admin" });\n';
    const moved = withIds("lib/b.ts", undefined, old, ["0".repeat(40), "3".repeat(40)]);
    expect(found([moved])).toEqual(["access admin"]);
    expect(found([withIds("lib/gone.ts", old, undefined, ["4".repeat(40), "0".repeat(40)]), moved])).toEqual([]);
    expect(found([moved])).toEqual(["access admin"]);
    // A script, once run by a deploy and once not.
    const script = withIds("scripts/s.sh", "#!/bin/sh\necho a\n", "#!/bin/sh\necho b\n", ["5".repeat(40), "6".repeat(40)]);
    const plain = found([script]);
    const deployed = found([{ ...script, onServer: true }]);
    expect(deployed).not.toEqual(plain);
    expect(found([script])).toEqual(plain);
    expect(found([{ ...script, onServer: true }])).toEqual(deployed);
  });

  // The join of 5ea5df87 with the comparison across files (review of e50a1872): one file's allowance for the comparison,
  // the files that could not be read left out of it, and the same answer when a judgement is made again.
  it("compares the files with each other with one file's allowance: a comparison that uses it up asks as a change that could not be read as a whole", () => {
    const filler = (tag: string) => Array.from({ length: 3000 }, (_, n) => `// ${tag} note ${n}`).join("\n");
    const action = (name: string, check: string, tag: string) => `"use server";\nexport async function ${name}() {\n  ${check};\n  go();\n}\n${filler(tag)}\n`;
    const files: ChangedFile[] = Array.from({ length: 30 }, (_, at) => [
      { path: `app/admin/old${at}.ts`, before: { mode: "100644", text: action(`wipe${at}`, 'await requireRole(["admin"])', `old${at}`) } },
      { path: `app/admin/new${at}.ts`, after: { mode: "100644", text: action(`list${at}`, "await requireSessionUser()", `new${at}`) } }
    ]).flat();
    try {
      // Each file fits its own allowance; the comparison of 30 gone actions with 30 new ones beside them does not.
      setWorkLimitsForTests({ file: 1_600_000, change: 1e12 });
      expect(mustAskEffects(files).map(({ key }) => key)).toEqual(["unread:change#across-files"]);
      setWorkLimitsForTests({ file: 12_800_000, change: 1e12 });
      expect(mustAskEffects(files).map(({ key }) => key)).toEqual(Array.from({ length: 30 }, (_, at) => `access-moved:app/admin/new${at}.ts#list${at}`));
    } finally {
      setWorkLimitsForTests(undefined);
    }
  }, 120_000);

  it("leaves a file that could not be read out of the comparison, which then reads the others as usual", () => {
    const big = file("lib/big.ts", "", "const a = b(c, d);\n".repeat(200_000));
    setWorkLimitsForTests({ file: 2_000_000, change: 1e12 });
    try {
      expect(mustAskEffects([big, file("lib/b.ts", "const DAILY_LIMIT_USD = 20;", "const DAILY_LIMIT_USD = 21;")]).map(({ key }) => key)).toEqual(["unread:lib/big.ts", "limit:lib/b.ts#DAILY_LIMIT_USD"]);
      // Remembered from a reading with more room, it is read again for the comparison: where that uses up its allowance
      // now, it is a file that could not be read.
      const kept: ChangedFile = { path: "lib/kept.ts", before: { mode: "100644", id: "7".repeat(40), text: "" }, after: { mode: "100644", id: "8".repeat(40), text: big.after!.text } };
      setWorkLimitsForTests({ file: 1e12, change: 1e12 });
      expect(mustAskEffects([kept])).toEqual([]);
      setWorkLimitsForTests({ file: 2_000_000, change: 1e12 });
      expect(mustAskEffects([kept]).map(({ key }) => key)).toEqual(["unread:lib/kept.ts"]);
    } finally {
      setWorkLimitsForTests(undefined);
    }
  }, 120_000);

  it("lets other work of the app run after each file it reads for the comparison too, not only after each file's own check", async () => {
    const files = Array.from({ length: 10 }, (_, at) => file(`lib/turn${at}.ts`, `export const t${at} = 1;\n`, `export const t${at} = 2;\n`));
    // Other work: one step each time the app lets it run.
    let turns = 0;
    let done = false;
    const other = () => {
      turns += 1;
      if (!done) setImmediate(other);
    };
    setImmediate(other);
    const effects = await mustAskEffectsInTurns(files, [], 0).finally(() => (done = true));
    expect(effects).toEqual([]);
    // A turn after each file's own check, after each file's tokens for the comparison, and after the comparison.
    expect(turns).toBeGreaterThanOrEqual(2 * files.length);
  });

  it("asks the same when a change is judged again from what was remembered of its files", () => {
    const files: ChangedFile[] = Array.from({ length: 8 }, (_, at) => ({
      path: `lib/q${at}.ts`,
      before: { mode: "100644", id: `${at}a`.repeat(20), text: `export const A${at} = 1;\n` },
      after: { mode: "100644", id: `${at}c`.repeat(20), text: `export const A${at} = 1;\n${Array.from({ length: 3000 }, (_, n) => `export function f${n}(a) { return g(a, ${n}); }`).join("\n")}\n` }
    }));
    setWorkLimitsForTests({ file: 3_200_000, change: 1e12 });
    try {
      expect(mustAskEffects(files)).toEqual([]);
      // Remembered now: only the comparison reads the files again, each with its own allowance as at first.
      expect(mustAskEffects(files)).toEqual([]);
    } finally {
      setWorkLimitsForTests(undefined);
    }
  }, 120_000);

  it("remembers by the text it read, never by the object ids alone: a forged object read once leaves nothing for the real one", () => {
    const ids: [string, string] = ["7".repeat(40), "8".repeat(40)];
    const version = (text: string) => ({ path: "lib/forged.ts", before: { mode: "100644", id: ids[0], text: "" }, after: { mode: "100644", id: ids[1], text } });
    // The same ids, first with a harmless text, then with what the object really holds.
    expect(found([version("export const forged = 1;\n")])).toEqual([]);
    expect(found([version("logger.info(process.env.SESSION_SECRET);\n")])).toEqual(["credentials print"]);
    // The same for a file gone in the same change: what it held is compared by its text.
    const old = 'create({ role: "admin" });\n';
    const moved = { path: "lib/b2.ts", after: { mode: "100644", id: "9".repeat(40), text: old } };
    const gone = (text: string) => ({ path: "lib/gone2.ts", before: { mode: "100644", id: "a".repeat(40), text } });
    expect(found([gone(old), moved])).toEqual([]);
    expect(found([gone("export const other = 1;\n"), moved])).toEqual(["access admin"]);
  });

  it("still reads nothing of a change past the wide bound of all its files together, and a file gone in the same change that is too busy excuses nothing", () => {
    setWorkLimitsForTests({ file: 2_000_000, change: 5_000_000 });
    try {
      const small = (at: number) => file(`lib/s${at}.ts`, "", `const s${at} = "${"y".repeat(60_000)}";`);
      expect(() => mustAskEffects(Array.from({ length: 12 }, (_, at) => small(at)))).toThrow("reading this change takes too long");
      expect(mustAskEffects(Array.from({ length: 3 }, (_, at) => small(at)))).toEqual([]);
      // A file gone in the same change that cannot be read in its allowance: the file it moved to is read as new.
      const old = 'create({ role: "admin" });\n';
      const gone = { path: "lib/a.ts", before: { mode: "100644", text: `${old}${"// x\n".repeat(200_000)}` } } as ChangedFile;
      expect(found([gone, file("lib/b.ts", undefined, old)])).toEqual(["rules unread", "access admin"]);
    } finally {
      setWorkLimitsForTests(undefined);
    }
  });

  it.each<[string, ChangedFile]>([
    ["300 KB of a limit without a value", file("lib/a.ts", "", "maxBudgetUsd = \n".repeat(20_000))],
    ["20,000 schedules", file("lib/a.ts", Array.from({ length: 20_000 }, (_, at) => `{ cron: "${at % 60} ${at % 24} * * *" },`).join("\n"), Array.from({ length: 20_000 }, (_, at) => `{ cron: "*/${1 + (at % 50)} * * * *" },`).join("\n"))],
    ["5,000 containers", file("docker-compose.yml", COMPOSE(""), `services:\n${Array.from({ length: 5000 }, (_, at) => `  s${at}:\n    image: a\n`).join("")}`)],
    ["a pattern that never ends", file("lib/a.ts", "", "/[ ".repeat(200_000))],
    ["a file as large as one may be", file("lib/a.ts", "", "const a = b(c, d);\n".repeat(400_000))]
  ])("is stopped, not waited for: %s", (_name, input) => {
    const start = process.cpuUsage();
    expect(mustAskEffects([input])).toEqual([expect.objectContaining({ item: "rules", key: `unread:${input.path}` })]);
    expect(secondsOfWork(start)).toBeLessThan(20);
  }, 60_000);

  it("a line that only moved with its file is not new, one that came along is", () => {
    const old = 'create({ role: "admin" });\n';
    expect(found(change({ "lib/a.ts": old }, { "lib/b.ts": old }))).toEqual([]);
    expect(found(change({ "lib/a.ts": old }, { "lib/b.ts": `${old}other({ role: "admin" });\n` }))).toEqual(["access admin"]);
    expect(found(change({ "tests/a.test.ts": old }, { "lib/b.ts": old }))).toEqual(["access admin"]);
  });

  describe("a watched file that is new", () => {
    const added = (path: string, text: string): ChangedFile => ({ ...file(path, undefined, text), isNew: true });
    const RULES = 'export function rule(a) {\n  if (a.open) return ask("a");\n  if (a.late) return ask("b");\n  return auto("ok");\n}\n';

    it("does not ask by itself, but what it does is looked at", () => {
      for (const path of ["lib/must-ask/other.ts", "lib/access-control.ts", "tests/gate-conformance/more.ts", "docs/security/must-ask.md", "tests/must-ask-more.test.ts"]) expect(found([added(path, RULES)]), path).toEqual([]);
      expect(found([added("lib/must-ask/other.ts", "logger.info(process.env.SESSION_SECRET);")])).toEqual(["credentials print"]);
      expect(found([added("lib/must-ask/other.ts", `const t = "${TOKEN}";`)])).toEqual(["credentials secret"]);
    });

    it("asks where the code that uses it changes", () => {
      expect(found([added("lib/must-ask/other.ts", RULES), file("lib/must-ask/effects.ts", "a();", 'import "./other";\na();')])).toEqual(["rules place"]);
    });

    it("asks when it was there before, and when the app cannot tell", () => {
      expect(found([{ ...added("lib/must-ask/other.ts", RULES), isNew: false }])).toEqual(["rules place"]);
      expect(of("lib/must-ask/other.ts", undefined, RULES)).toEqual(["rules place"]);
    });

    it("asks when another file was renamed onto it, also with changes", () => {
      const changed = RULES.replace("a.open", "false");
      for (const old of ["lib/rules.ts", "docs/rules.md", "public/rules"]) expect(found([file(old, RULES, undefined), added("lib/must-ask/other.ts", changed)]), old).toEqual(["rules place"]);
      expect(found([{ path: "public/rules.png", before: { mode: "100644", id: "1" } }, added("lib/must-ask/other.ts", changed)])).toContain("rules place");
      expect(found([file("lib/old.ts", "a();\nb();\nc();\n", undefined), added("lib/must-ask/other.ts", RULES)])).toEqual([]);
    });

    it("asks where a file takes effect by being there", () => {
      for (const path of [".npmrc", "next.config.js", "vite.config.ts", "vitest.workspace.ts", "node_modules/vitest/index.js"]) expect(found([added(path, "x")]), path).toEqual(["rules place"]);
    });
  });

  it("another version of the same effect is another question", () => {
    const [low, high] = [40, 4000].map((usd) => mustAskEffects([file("lib/a.ts", "const DAILY_LIMIT_USD = 20;", `const DAILY_LIMIT_USD = ${usd};`)])[0]);
    expect(low.key).toBe(high.key);
    expect(low.fingerprint).not.toBe(high.fingerprint);
  });
});
