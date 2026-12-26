import { existsSync, lstatSync, statSync } from "node:fs";
import { join } from "node:path";

import { SECRET_KEY_SOURCE, TOKEN_SHAPE_PATTERNS } from "@/lib/logging/redaction-patterns";
import { getLogDirectory } from "@/lib/logging/logger";
import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { capText, oneLine } from "@/lib/playbooks/text";
import { runNpmAudit } from "./npm-audit";
import { listRepoFiles, readTextFile, repoRootFor } from "./repo-files";
import { blankNonCode, functionBody, isCall, localFunctions } from "./source-scan";
import type { CollectorContext } from "./types";

/**
 * Security audit collectors: FACTS, never secret values. Secrets are present / length / age. Scan findings are line, file and
 * pattern or handler name only, line first so the final redaction does not take the line number for a secret's value.
 */

export const SECRET_ENV_NAMES = ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;

const SECRET_NAME = new RegExp(`^${SECRET_KEY_SOURCE}$`, "i");
export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) || /(encryption|private|_key$|^key$)/i.test(name);
}

/** Presence, length and first-seen age of a secret environment variable. The value is never read into the output. */
export function describeSecret(name: string, value: string | undefined, now: Date, persist = true): string {
  if (!value) return `${name} is NOT SET`;
  const marker = `secret_seen:${name}`;
  const stored = readMetadataValue(marker);
  let since = now.toISOString();
  const [seenLength, seenAt] = (stored ?? "").split("|");
  if (stored && Number(seenLength) === value.length && seenAt) {
    since = seenAt;
  } else if (persist) {
    writeMetadataValue(marker, `${value.length}|${since}`);
  }
  const days = Math.max(0, Math.floor((now.getTime() - new Date(since).getTime()) / 86_400_000));
  return `${name} is present (${value.length} characters, unchanged for ${days} day${days === 1 ? "" : "s"}, first seen ${since.slice(0, 10)})`;
}

// --- npm audit ---

interface AuditJson {
  metadata?: { vulnerabilities?: Record<string, number> };
  vulnerabilities?: Record<string, { severity?: string; isDirect?: boolean; via?: Array<string | { title?: string; url?: string }>; fixAvailable?: unknown }>;
}

export async function collectNpmAudit(context: CollectorContext): Promise<string> {
  const root = repoRootFor(context);
  if (!existsSync(join(root, "package-lock.json"))) {
    return "(no package-lock.json in the repository: nothing to audit)";
  }
  const run = context.runCommand ?? ((_command, _args, cwd) => runNpmAudit(context.project.id, cwd));
  let result;
  try {
    result = await run("npm", ["audit", "--json", "--prefix", root], root);
  } catch (error) {
    context.markUnavailable?.();
    return `(npm audit could not run: ${oneLine(error instanceof Error ? error.message : String(error), 200)}. Treat as unknown, not as clean.)`;
  }
  let parsed: AuditJson;
  try {
    parsed = JSON.parse(result.stdout) as AuditJson;
    // npm reports its own errors as JSON too; without the counts that would read as "total 0".
    if (!parsed?.metadata?.vulnerabilities) throw new Error("no vulnerability counts");
  } catch {
    context.markUnavailable?.();
    return `(npm audit gave no usable output, probably offline: ${oneLine(result.stderr || result.stdout, 200)}. Treat as unknown, not as clean.)`;
  }
  const counts = parsed.metadata?.vulnerabilities ?? {};
  const total = Object.entries(counts).filter(([key]) => key !== "total").reduce((sum, [, n]) => sum + n, 0);
  const lines = [`Vulnerabilities: ${Object.entries(counts).filter(([k]) => k !== "total").map(([k, n]) => `${k}=${n}`).join(", ") || "none"} (total ${total})`];
  const order = ["critical", "high", "moderate", "low", "info"];
  const entries = Object.entries(parsed.vulnerabilities ?? {}).sort(([, a], [, b]) => order.indexOf(a.severity ?? "info") - order.indexOf(b.severity ?? "info"));
  for (const [name, entry] of entries.slice(0, 25)) {
    const titles = (entry.via ?? []).filter((via): via is { title?: string } => typeof via === "object").map((via) => via.title).filter(Boolean).slice(0, 2);
    lines.push(`- ${name} [${entry.severity}] ${entry.isDirect ? "direct" : "indirect"}${entry.fixAvailable ? ", fix available" : ", no fix"}${titles.length ? `: ${titles.join("; ")}` : ""}`);
  }
  return lines.join("\n");
}

// --- secrets and redaction scan ---

const SCAN_EXTENSIONS = /\.(ts|tsx|js|mjs|cjs|json|ya?ml|md|sh|env|txt|toml|conf)$/i;
const SKIP_FILES = /(^|\/)(package-lock\.json|tests?\/|.*\.test\.[tj]sx?$|.*\.example$)/;
const NAMED_LITERAL = new RegExp(`${SECRET_KEY_SOURCE}["']?\\s*[:=]\\s*["']([A-Za-z0-9+/_\\-=.]{16,})["']`, "i");

const SHAPE_NAMES = ["Anthropic API key", "API key (sk-)", "GitHub token", "GitHub fine-grained token", "Slack token", "AWS access key", "private key block", "JWT", "URL with credentials", "database URL with credentials"];

export interface SecretFinding {
  file: string;
  line: number;
  pattern: string;
}

export function scanTextForSecrets(file: string, text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.length > 2000) continue;
    let matched: string | undefined;
    TOKEN_SHAPE_PATTERNS.forEach(([pattern], index) => {
      if (matched) return;
      pattern.lastIndex = 0;
      if (pattern.test(line)) matched = SHAPE_NAMES[index] ?? "token shape";
      pattern.lastIndex = 0;
    });
    if (!matched) {
      const named = NAMED_LITERAL.exec(line);
      // Placeholders and references are not secrets.
      if (named && !/^(\$\{|process\.env|your[-_]|example|changeme|xxx|<)/i.test(named[1]) && !/^[A-Z_]+$/.test(named[1])) matched = "secret-named key with a literal value";
    }
    if (matched) findings.push({ file, line: i + 1, pattern: matched });
  }
  return findings;
}

export function collectSecretsScan(context: CollectorContext): string {
  const root = repoRootFor(context);
  const files = listRepoFiles(root, (path) => (SCAN_EXTENSIONS.test(path) || /(^|\/)\.env/.test(path)) && !SKIP_FILES.test(path));
  const findings: SecretFinding[] = [];
  const trackedEnv = files.filter((file) => /(^|\/)\.env($|\.)/.test(file) && !/\.example$/.test(file));
  for (const file of files) {
    const text = readTextFile(root, file, 300_000);
    if (text) findings.push(...scanTextForSecrets(file, text));
  }
  const logDir = context.repoRoot ? undefined : getLogDirectory();
  const logFindings: SecretFinding[] = [];
  if (logDir && existsSync(logDir)) {
    for (const name of listRepoFiles(logDir, (path) => /^app-.*\.log$/.test(path)).slice(-2)) {
      const text = readTextFile(logDir, name, 20_000_000);
      if (text) logFindings.push(...scanTextForSecrets(`logs/${name}`, text.slice(-2_000_000)));
    }
  }
  const lines = [`Scanned ${files.length} repository files${logDir ? " and the two newest log files" : ""} for token shapes and secret-named literals.`];
  if (trackedEnv.length) lines.push(`WARNING: environment files present in the repository: ${trackedEnv.join(", ")} (contents not read into this report).`);
  const all = [...findings, ...logFindings];
  lines.push(all.length ? `Findings (${all.length}), location and pattern only:` : "No findings.");
  for (const finding of all.slice(0, 40)) lines.push(`- line ${finding.line} of ${finding.file} (${finding.pattern})`);
  if (all.length > 40) lines.push(`- … ${all.length - 40} more`);
  return lines.join("\n");
}

// --- authorization on server actions and routes ---

const AUTH_CALL = /\b(requireRole|requireSessionUser|requireProjectAccess|requireClaudeLoginApiAccess|getSessionUser|getCurrentUser|canAccess\w*|canManage\w*|canAnswerDecision|isAdmin|authorize\w*|assertAccess\w*|requireAdmin|answerDecision|verify\w*Auth\w*)\s*\(/;
const PUBLIC_OK = /(login|logout|oauth|callback|health|signin|register)/i;

export interface AuthzFinding {
  file: string;
  exportName: string;
  line: number;
}

const AUTH_CALLS = new RegExp(AUTH_CALL.source, "g");

/**
 * Whether a blanked function body itself calls one of AUTH_CALL. A `function` declared in the same file does not
 * count by its name, only by what is in its own body.
 */
function callsCheck(body: string, declared: Set<string>): boolean {
  return [...body.matchAll(AUTH_CALLS)].some((match) => {
    const before = body.slice(0, match.index).trimEnd();
    if (/\bfunction\s*\*?$/.test(before) || !isCall(body, match.index, match[1].length)) return false;
    return !declared.has(match[1]) || (before.endsWith(".") && !before.endsWith("..."));
  });
}

/**
 * Heuristic: exported server actions and route handlers whose body shows no authorization call. A call to a
 * `function` declared at the top level of the same file also counts when that function's own body makes one (one
 * level only, never in .tsx files). Comments, strings and regular expressions are blanked first.
 *
 * Limits: it looks for the text of a call, not whether it runs or its result is enforced, so a check inside a closure
 * that is never run counts. A check-like name that is not a `function` of this file (an arrow function, an object
 * method) counts by its name.
 */
export function scanAuthz(file: string, text: string): AuthzFinding[] {
  const out: AuthzFinding[] = [];
  const isRoute = /(^|\/)route\.ts$/.test(file);
  const isActions = /(^|\/)actions\.tsx?$/.test(file) || /^\s*["']use server["']/m.test(text);
  if (!isRoute && !isActions) return out;
  const pattern = isRoute
    ? /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/g
    : /export\s+async\s+function\s+(\w+)/g;
  // Exports are found in the raw text, so a misread comment or string cannot hide a handler from the scan.
  const starts: Array<{ name: string; index: number; keyword: number }> = [];
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) starts.push({ name: m[1], index: m.index, keyword: m.index + m[0].indexOf("function") });
  const code = blankNonCode(text);
  const local = code === undefined ? undefined : localFunctions(code);
  // In .tsx, JSX text is indistinguishable from code here.
  const helpers = local && !file.endsWith(".tsx")
    ? [...local.helpers].filter(([, body]) => callsCheck(body, local.declared)).map(([name]) => name)
    : [];
  const helperCall = helpers.length ? new RegExp(`(?<![\\p{ID_Continue}$]|(?<!\\.\\.)\\.\\s*)(?:${helpers.map((name) => name.replace(/\$/g, "\\$")).join("|")})\\s*\\(`, "u") : undefined;
  for (const start of starts) {
    const body = code === undefined || !local ? undefined : functionBody(code, start.keyword);
    const checked = body !== undefined && local !== undefined && (callsCheck(body, local.declared) || Boolean(helperCall?.test(body)));
    if (!checked && !PUBLIC_OK.test(`${file} ${start.name}`)) {
      out.push({ file, exportName: start.name, line: text.slice(0, start.index).split("\n").length });
    }
  }
  return out;
}

export function collectAuthzScan(context: CollectorContext): string {
  const root = repoRootFor(context);
  const files = listRepoFiles(root, (path) => /^(app|lib)\//.test(path) && /\.(ts|tsx)$/.test(path) && (/(^|\/)(actions\.tsx?|route\.ts)$/.test(path) || /actions\//.test(path)));
  const findings: AuthzFinding[] = [];
  let scanned = 0;
  for (const file of files) {
    const text = readTextFile(root, file, 300_000);
    if (!text) continue;
    scanned += 1;
    findings.push(...scanAuthz(file, text));
  }
  const lines = [`Scanned ${scanned} server-action and route files (static heuristic: looks for a require*/can*/authorize call in each exported handler, or in a function of the same file that it calls).`];
  lines.push(findings.length ? `Handlers with no visible authorization (${findings.length}); verify each, it may check access in an imported or deeper helper:` : "Every exported handler shows an authorization call.");
  for (const f of findings.slice(0, 40)) lines.push(`- line ${f.line} of ${f.file} (${f.exportName})`);
  return lines.join("\n");
}

// --- container and compose ---

const LOOPBACK_PUBLISH = /^(?:127\.0\.0\.1|\[::1\]):/;

// Files Docker Compose can read besides, or instead of, docker-compose.yml. They are not read here.
const OTHER_COMPOSE_FILES = [
  "docker-compose.override.yml", "docker-compose.override.yaml", "compose.override.yml", "compose.override.yaml",
  "docker-compose.yaml", "compose.yaml", "compose.yml"
];

/** A `- value` entry on one line: fully quoted without backslashes, or one plain token. */
const PORT_ENTRY = /^- +(?:"[^"\\]*"|'[^']*'|[^\s"'&*![\]{}|>#%@`,?](?:\S*[^\s:])?)(?:\s+#.*)?$/;

/** The line without a trailing comment, where that can be told without parsing; otherwise the whole line. */
function withoutComment(line: string): string {
  if (!/["']/.test(line)) return line.replace(/\s#.*$/, "").trimEnd();
  return line.replace(/^(- +(?:"[^"\\]*"|'[^']*'))\s+#.*$/, "$1");
}

/**
 * Why the port entries read from `compose` may not be all that it publishes; empty when every form in it is one that
 * is read. It accepts a short list of forms and gives a reason for the rest, so it also warns on some harmless files.
 * Lines that are wholly a comment are skipped. The reasons are fixed phrases that quote nothing from the file.
 */
function unverifiedPortForms(compose: string): string[] {
  const reasons = new Set<string>();
  if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(compose)) reasons.add("unusual line break characters");
  let list: { indent: number; entryIndent?: number } | undefined;
  for (const raw of compose.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    const code = withoutComment(line);
    if (list) {
      if (line.startsWith("-")) {
        list.entryIndent ??= indent;
        if (!PORT_ENTRY.test(line) || indent < list.indent || indent !== list.entryIndent) reasons.add("a port entry in a form that is not read");
        continue;
      }
      if (indent > list.indent || !/^[A-Za-z0-9_.-]+:(?:\s|$)/.test(line)) reasons.add("a port list followed by an unexpected line");
      list = undefined;
    }
    if (/^ports:(?:\s+#.*)?$/.test(line)) {
      list = { indent };
      continue;
    }
    if (/(?<![A-Za-z0-9_-])ports(?![A-Za-z0-9_-])/.test(code)) reasons.add("`ports` written other than as a plain block list");
    if (code.includes("network_mode") && !/^network_mode: +(?:bridge|none|"bridge"|"none"|'bridge'|'none')$/.test(code)) reasons.add("a network mode other than bridge or none");
    if (/(?<![A-Za-z0-9_-])(?:extends|include)(?:["']?\s*:|["']?$)/.test(code) || /<<["']?\s*(?::|$)/.test(code)) reasons.add("settings brought in by extends, include or a merge key");
    if (/(?:^|:\s+|["']:|-\s+|[[{,?]\s*)[&*!][^\s,\]}]/.test(code)) reasons.add("an anchor, alias or tag");
    if (/(?:^|[[{,]\s*|-\s+)\?(?:\s|$)/.test(code)) reasons.add("a complex key");
    // A backslash in the last part of a quoted key can spell any key name.
    if (/\\[^"\\]*"\s*:/.test(code)) reasons.add("an escaped quoted key");
    // A flow mapping can run over lines that only look like comments, so any that is not empty is not read.
    if (/(?:^|^---\s+|:\s+|["']:|-\s+|\?\s+|[[{,]\s*)\{(?!\s*\})/.test(code)) reasons.add("a flow mapping");
    // A network named `host`, or a macvlan or ipvlan one, opens ports without a `ports:` entry.
    if (/^(?:- +)?["']?host["']?\s*:|^["']?(?:host|macvlan|ipvlan)["']?$|(?<![A-Za-z0-9_])(?:name|driver):\s*["']?(?:host|macvlan|ipvlan)(?![A-Za-z0-9_.-])/.test(code)) {
      reasons.add("a host, macvlan or ipvlan network");
    }
  }
  return [...reasons];
}

/** True unless the file is known to be absent. */
function mayExist(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * The "Published ports" line. Only an entry that starts with exactly `127.0.0.1:` or `[::1]:`, once each
 * `${VAR:-default}` is replaced by its default, counts as loopback. `localhost`, `::1` without brackets, other
 * 127.x addresses and every unresolved form are flagged on purpose (the stricter reading). With any reason in
 * `unverified`, the line says "could not verify" and labels what was read as incomplete.
 *
 * This is a text-pattern check of docker-compose.yml, not a compose parser, and it does not read `.env` or the
 * shell, so a variable there can open a port that reads as loopback here. The checkout can also change while it is
 * read (docs/security/threat-model.md, Known gaps).
 */
function describePorts(entries: string[], unverified: string[]): string {
  const resolved = entries.map((entry) => ({ entry, value: entry.replace(/\$\{[A-Za-z_]\w*:-([^${}]*)\}/g, "$1") }));
  const open = resolved.some(({ value }) => !LOOPBACK_PUBLISH.test(value));
  const fromVariable = resolved.some(({ entry, value }) => LOOPBACK_PUBLISH.test(value) && !LOOPBACK_PUBLISH.test(entry));
  const read = unverified.length
    ? `could not verify (${unverified.join("; ")})${entries.length ? `; entries read, incomplete: ${entries.join(", ")}` : ""}`
    : entries.join(", ") || "none";
  return [
    `Published ports: ${read}`,
    open ? " (not bound to loopback only; put a proxy or firewall in front)" : "",
    fromVariable ? " (a variable sets the host address; this report shows the default only, and .env can open it)" : ""
  ].join("");
}

export function collectContainerConfig(context: CollectorContext): string {
  const root = repoRootFor(context);
  const env = context.env ?? process.env;
  const lines: string[] = [];
  const compose = readTextFile(root, "docker-compose.yml", 100_000);
  const dockerfile = readTextFile(root, "Dockerfile", 100_000);
  const fileReasons: string[] = [];
  if (compose === undefined && mayExist(join(root, "docker-compose.yml"))) fileReasons.push("docker-compose.yml is there but could not be read");
  for (const name of OTHER_COMPOSE_FILES) if (mayExist(join(root, name))) fileReasons.push(`${name} may be present and is not read`);
  if (!compose && !dockerfile && !fileReasons.length) return "(no docker-compose.yml or Dockerfile in the repository)";
  if (!compose && fileReasons.length) lines.push(describePorts([], fileReasons));
  if (compose) {
    const required: string[] = [];
    const optional: string[] = [];
    const literal: string[] = [];
    const ports: string[] = [];
    let inPorts = false;
    for (const raw of compose.split("\n")) {
      const line = raw.trim();
      const kv = /^([A-Z][A-Z0-9_]*):\s*(.*)$/.exec(line);
      if (kv && isSecretName(kv[1])) {
        if (/\$\{[^}]*:\?/.test(kv[2])) required.push(kv[1]);
        else if (/\$\{/.test(kv[2]) || kv[2] === "") optional.push(kv[1]);
        else literal.push(kv[1]);
      }
      // A blank or comment line does not end the list: the entries after it are still published.
      if (inPorts && (line === "" || line.startsWith("#"))) continue;
      if (/^ports:/.test(line)) inPorts = true;
      else if (inPorts && line.startsWith("-")) ports.push(line.replace(/^-\s*/, "").replace(/["']/g, ""));
      else if (inPorts && !line.startsWith("-")) inPorts = false;
    }
    lines.push(`Compose secret variables that must be set (\`\${VAR:?}\`): ${required.join(", ") || "none"}`);
    if (optional.length) lines.push(`Compose secret variables that are optional: ${optional.join(", ")}`);
    if (literal.length) lines.push(`WARNING: secret-named variables with a literal value in docker-compose.yml: ${literal.join(", ")} (values not shown)`);
    lines.push(describePorts(ports, [...fileReasons, ...unverifiedPortForms(compose)]));
    lines.push(`privileged mode: ${/privileged:\s*true/.test(compose) ? "YES" : "no"}; docker socket mounted: ${/docker\.sock/.test(compose) ? "YES" : "no"}; compose user: ${/^\s*user:/m.test(compose) ? "set" : "not set"}; RF_APP_USER: ${/RF_APP_USER:\s*(\S+)/.exec(compose)?.[1] ?? "not set"}`);
  }
  if (dockerfile) {
    const user = [...dockerfile.matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
    lines.push(`Dockerfile USER: ${user.length ? user.join(", ") : "none (runs as root; the app switches to per-project users itself)"}`);
    lines.push(`Dockerfile secrets baked in: ${/^(ENV|ARG)\s+\w*(SECRET|TOKEN|PASSWORD|KEY)\w*\s*=?\s*\S+/im.test(dockerfile) ? "POSSIBLE, check ENV/ARG lines" : "none seen"}`);
  }
  lines.push("Running deployment secrets (presence, length, age only):");
  for (const name of SECRET_ENV_NAMES) lines.push(`- ${describeSecret(name, env[name], context.now, !context.env)}`);
  return lines.join("\n");
}

// --- per-project Unix user isolation ---

export function collectIsolationCheck(context: CollectorContext): string {
  const env = context.env ?? process.env;
  const lines = [
    `RF_STRICT_PROJECT_USERS: ${env.RF_STRICT_PROJECT_USERS ?? "not set"} (must be 1 so a missing user is an error, not a fallback to the app user)`,
    `RF_APP_USER: ${env.RF_APP_USER ?? "not set"}`,
    `Project uid range: ${env.RF_PROJECT_UID_MIN ?? "default"} + ${env.RF_PROJECT_UID_RANGE ?? "default"}`
  ];
  const root = context.repoRoot ? undefined : repoRootFor(context);
  if (root && existsSync(root)) {
    try {
      const stat = statSync(root);
      lines.push(`Project checkout owner uid ${stat.uid}, mode ${(stat.mode & 0o777).toString(8)}${stat.mode & 0o007 ? " (WORLD ACCESSIBLE)" : ""}`);
      if (stat.uid === 0) lines.push("WARNING: the project checkout is owned by root, not a per-project user");
    } catch {
      lines.push("(checkout permissions unreadable)");
    }
  } else if (root) {
    lines.push("(project checkout not present on this host)");
  }
  lines.push(`Agents' environment is stripped of app secrets by withProjectEnv (lib/project-user-runtime.ts): ${SECRET_ENV_NAMES.map((name) => `${name} ${env[name] ? "present in the app" : "absent"}`).join("; ")}`);
  return lines.join("\n");
}

// --- Claude Code permission settings and host safety list ---

interface ClaudeSettings {
  permissions?: { allow?: string[]; deny?: string[]; ask?: string[]; defaultMode?: string };
}

function readClaudeSettings(root: string): { files: string[]; allow: string[]; deny: string[]; modes: string[] } {
  const out = { files: [] as string[], allow: [] as string[], deny: [] as string[], modes: [] as string[] };
  for (const file of [".claude/settings.json", ".claude/settings.local.json"]) {
    const text = readTextFile(root, file, 100_000);
    if (!text) continue;
    try {
      const parsed = JSON.parse(text) as ClaudeSettings;
      out.files.push(file);
      out.allow.push(...(parsed.permissions?.allow ?? []));
      out.deny.push(...(parsed.permissions?.deny ?? []));
      if (parsed.permissions?.defaultMode) out.modes.push(parsed.permissions.defaultMode);
    } catch {
      out.files.push(`${file} (invalid JSON)`);
    }
  }
  return out;
}

export function collectClaudePermissions(context: CollectorContext): string {
  const settings = readClaudeSettings(repoRootFor(context));
  const lines = [`Settings files: ${settings.files.join(", ") || "none in the repository"}`];
  lines.push(`defaultMode: ${settings.modes.join(", ") || "not set"}${settings.modes.includes("bypassPermissions") ? " (WIDE: bypasses every permission prompt)" : ""}`);
  lines.push(`Deny rules (${settings.deny.length}): ${settings.deny.slice(0, 30).join("; ") || "none"}`);
  const broad = settings.allow.filter((rule) => /^(Bash(\(\*\))?|Bash\(\*\)|\*)$/.test(rule.trim()));
  lines.push(`Allow rules (${settings.allow.length}): ${settings.allow.slice(0, 30).join("; ") || "none"}${broad.length ? " (WIDE: allows every shell command)" : ""}`);
  lines.push("One-shot playbook runs are limited to the read-only tools Read, Grep and Glob (lib/claude/one-shot.ts).");
  return lines.join("\n");
}

/** Entries of docs/security/host-safety-list.md: lines starting with "- ", with the backticked command or path. */
export function parseHostSafetyList(text: string): string[] {
  return text.split("\n").map((line) => /^\s*[-*]\s+(.*\S)/.exec(line)?.[1]).filter((entry): entry is string => Boolean(entry)).slice(0, 100);
}

export function collectHostSafety(context: CollectorContext): string {
  const root = repoRootFor(context);
  const text = readTextFile(root, "docs/security/host-safety-list.md", 100_000);
  if (!text) return "No host safety list exists yet (docs/security/host-safety-list.md). Bootstrap it: what agents running in auto mode must never touch on the host.";
  const entries = parseHostSafetyList(text);
  const settings = readClaudeSettings(root);
  const denyText = settings.deny.join("\n").toLowerCase();
  const lines = [`${entries.length} host safety list entries. "enforced" means a Claude Code deny rule mentions a command or path of the entry; "documented only" means the app cannot enforce it.`];
  for (const entry of entries) {
    const tokens = [...entry.matchAll(/`([^`]+)`/g)].map((m) => m[1].toLowerCase().split(/\s+/)[0]).filter(Boolean);
    const enforced = tokens.length > 0 && tokens.some((token) => denyText.includes(token));
    lines.push(`- ${oneLine(entry, 160)}: ${enforced ? "enforced by a deny rule" : "documented only"}`);
  }
  return capText(lines.join("\n"), 5000, "host safety list");
}
