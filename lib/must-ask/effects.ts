/**
 * Which items of the owner's must-ask list (docs/security/must-ask.md) a change would do, read from the files as they are
 * before and after it. Pure: the caller reads the files (lib/must-ask/read.ts). Text an agent wrote about the change is
 * never an input, so it can neither take a question away nor answer one.
 *
 * Each check compares what the code or setting does, not whether a word or a file name turns up in the change. Where an
 * effect has a point at which it happens, the app refuses it there as well: pushes (push-guard.ts), data upgrades
 * (upgrade-guard.ts), published ports before a deploy (scripts/exposure-guard.mjs) and spending limits
 * (lib/autonomy/policy-store.ts).
 */
import { createHash } from "node:crypto";

import { exposureWidened } from "./exposure";
import type { MustAskItem } from "./items";
import { GUARD_CALLS, GUARD_COMMANDS, PLACES, TEST_SETUP, WHOLE_FILES } from "./places";
import type { Place } from "./places";
import { secretsIn } from "./secret-values";
import { CLOSE, closingOf, declarationOf, definitionOf, OPEN, plainText, statements, stringValue, tokenize } from "./source";
import type { Statement, Token } from "./source";
import { readSettings } from "./yaml";
import type { Setting } from "./yaml";

export interface MustAskEffect {
  item: MustAskItem;
  /** The check and what it is about, stable across versions of the same work. */
  key: string;
  /** One plain sentence: what would happen. Never the value of a secret or of a setting of the server. */
  what: string;
  /** Of exactly this effect, before and after: an approval counts for this value only. */
  fingerprint: string;
}

export interface FileVersion {
  /** Git's mode: `120000` for a link (its text is where it points), `160000` for a submodule. */
  mode: string;
  /** Undefined when it could not be read. */
  text?: string;
}

export interface ChangedFile {
  path: string;
  before?: FileVersion;
  after?: FileVersion;
}

/** What one check found in one file. */
interface Found {
  rule: string;
  item: MustAskItem;
  about?: string;
  what: string;
  /** What the approval is for. */
  state: string;
}

interface Read {
  tokens: Token[];
  file: Statement[];
}

const LINK = "120000";
const SUBMODULE = "160000";
const SCRIPT = /\.[cm]?[jt]sx?$/i;
const SHELL = /(?:\.(?:sh|bash|zsh)|(?:^|\/)(?:Dockerfile|Makefile)[^/]*)$/i;
const COMPOSE = /(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/i;
const WORKFLOW = /^\.github\/(?:workflows|actions)\//i;
const PACKAGE = /(?:^|\/)package\.json$/;
const COMPILER = /^(?:tsconfig|jsconfig)[^/]*\.json$/;
const CHANGE_LOG = "docs/security/change-log.md";
/** Tests act on data of their own, never on the app's. */
const TEST = /^(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export function mustAskEffects(files: readonly ChangedFile[], ownSecrets: readonly string[] = []): MustAskEffect[] {
  return files.flatMap((file) =>
    checkFile(file, ownSecrets).map(({ rule, item, about, what, state }) => {
      const key = `${rule}:${file.path}${about ? `#${about}` : ""}`;
      return { item, key, what, fingerprint: createHash("sha256").update(JSON.stringify([key, state])).digest("hex").slice(0, 32) };
    })
  );
}

function checkFile(file: ChangedFile, ownSecrets: readonly string[]): Found[] {
  const { path } = file;
  const [before, after] = [file.before?.text, file.after?.text];
  const known = SCRIPT.test(path) || SHELL.test(path) || COMPOSE.test(path) || WORKFLOW.test(path) || PACKAGE.test(path);
  if (file.after && file.after.mode !== file.before?.mode && [LINK, SUBMODULE].includes(file.after.mode)) {
    return [{ rule: "link", item: "rules", what: `${path} would only point to other files, so the app could no longer tell which code or settings are used there.`, state: JSON.stringify(file.after) }];
  }
  if (known && file.after && after === undefined) {
    return [{ rule: "unread", item: "rules", what: `The app could not read ${path}, so it cannot tell whether the change does something that needs you.`, state: JSON.stringify([file.after, before]) }];
  }
  const found = [...wholeFile(path, before, after), ...(after === undefined ? [] : secrets(path, before ?? "", after, ownSecrets))];
  if (TEST_SETUP.test(path)) found.push(...testSetup(path, before, after));
  if (WORKFLOW.test(path)) found.push(...workflow(path, before, after));
  if (TEST.test(path)) return found;
  if (path === CHANGE_LOG) found.push(...changeLog(before ?? "", after ?? ""));
  if (PACKAGE.test(path) && before !== undefined) found.push(...packageScripts(before, after));
  if (COMPILER.test(path)) found.push(...compilerPaths(before, after));
  if (COMPOSE.test(path) && after !== undefined) found.push(...compose(before, after));
  if (SHELL.test(path) || WORKFLOW.test(path)) found.push(...shell(before ?? "", after ?? ""));
  if (SCRIPT.test(path)) found.push(...code(path, before, after));
  return found;
}

// --- Places that control an effect ------------------------------------------------------------------------------------

function wholeFile(path: string, before: string | undefined, after: string | undefined): Found[] {
  const does = (text: string | undefined) => (text === undefined ? "absent" : SCRIPT.test(path) ? plainText(tokenize(text)) : text.trimEnd());
  const place = WHOLE_FILES.find((entry) => entry.path.test(path));
  return place && does(before) !== does(after) ? [{ rule: "place", item: place.item, what: `This would change ${place.about}.`, state: JSON.stringify([does(before), does(after)]) }] : [];
}

/** One question for all places of a file that tell the reader the same. */
function places(path: string, was: Read, is: Read): Found[] {
  const changed = PLACES.filter((place) => place.path === path).flatMap((place) => {
    const [old, now] = [was, is].map((read) => declarationOf(read.file, place.name));
    if (!old || (now && (plainText(old) === plainText(now) || onlyStricter(place, old, now)))) return [];
    return [{ place, state: [plainText(old), now ? plainText(now) : "gone"] }];
  });
  return [...new Set(changed.map(({ place }) => place.about))].map((about) => {
    const same = changed.filter(({ place }) => place.about === about);
    return { rule: "place", item: same[0].place.item, about: same.map(({ place }) => place.name).join("+"), what: `This would change ${about}.`, state: JSON.stringify(same.map(({ state }) => state)) };
  });
}

function onlyStricter(place: Place, old: readonly Token[], now: readonly Token[]): boolean {
  if (place.stricter === "grows") {
    const entries = (tokens: readonly Token[]) => splitList(tokens.slice(tokens.findIndex(({ text }) => text === "=") + 1)).map(plainText);
    const kept = entries(now);
    // Everything it had, in the same order, and only literals besides.
    let at = 0;
    for (const entry of entries(old)) {
      at = kept.indexOf(entry, at) + 1;
      if (at === 0) return false;
    }
    return now.every(({ kind, text }) => kind !== "word" || old.some((token) => token.text === text));
  }
  return place.stricter === "refuses" && plainText(withoutNewRefusals(old, now)) === plainText(old);
}

/** The parts of `[a, b, c]`. */
function splitList(tokens: readonly Token[]): Token[][] {
  const parts: Token[][] = [];
  let start = 1;
  for (let at = 1; at < tokens.length; at += 1) {
    if (OPEN.has(tokens[at].text)) at = closingOf(tokens, at);
    else if (tokens[at].text === "," || tokens[at].text === "]") {
      if (at > start) parts.push(tokens.slice(start, at));
      if (tokens[at].text === "]") break;
      start = at + 1;
    }
  }
  return parts;
}

/** Leaves out each `if (…) { return false; }` the old text does not have, when its condition only asks something. */
function withoutNewRefusals(old: readonly Token[], now: readonly Token[]): Token[] {
  const had = plainText(old);
  const kept: Token[] = [];
  for (let at = 0; at < now.length; at += 1) {
    if (now[at].text === "if" && now[at + 1]?.text === "(" && [";", "{", "}"].includes(now[at - 1]?.text ?? "")) {
      const close = closingOf(now, at + 1);
      const refusal = plainText(now.slice(close + 1, close + 6));
      const asked = now.slice(at + 2, close);
      const calls = asked.filter((token, index) => token.kind === "word" && asked[index + 1]?.text === "(");
      const harmless = !asked.some(({ text }) => /^(?:=>|\+\+|--|[-+*/|&?]*=)$/.test(text) || text === "delete") && calls.every(({ text }) => /^(?:has|is|can|get|find|includes)(?:[A-Z]\w*)?$/.test(text));
      if (refusal === "{ return false ; }" && harmless && !had.includes(plainText(now.slice(at, close + 6)))) {
        at = close + 5;
        continue;
      }
    }
    kept.push(now[at]);
  }
  return kept;
}

/** A guard's call that is there less often than before. */
function guardCalls(was: Read, is: Read): Found[] {
  const count = (read: Read, call: string) => read.tokens.filter(({ text }, index) => text === call && read.tokens[index + 1]?.text === "(" && read.tokens[index - 1]?.text !== "function").length;
  const fewer = GUARD_CALLS.map((guard) => ({ ...guard, from: count(was, guard.call), to: count(is, guard.call) })).filter(({ from, to }) => to < from);
  return fewer.map(({ call, item, what, from, to }) => ({ rule: "guard-call", item, about: call, what, state: `${from} ${to}` }));
}

// --- The checks and the record ------------------------------------------------------------------------------------------

/** One more thing that is reset between tests, with its import, is ordinary. */
function testSetup(path: string, before: string | undefined, after: string | undefined): Found[] {
  const [old, now] = [before, after].map((text) => tokenize(text ?? ""));
  const had = new Set(old.map(({ text }) => text));
  const resets = (token: Token | undefined) => token?.kind === "word" && /^(?:reset|remove|clear)[A-Z]\w*$/.test(token.text) && !had.has(token.text);
  const kept: Token[] = [];
  for (let at = 0; at < now.length; at += 1) {
    if (resets(now[at]) && [";", "{", "}"].includes(now[at - 1]?.text ?? "") && now[at + 1]?.text === "(" && now[at + 2]?.text === ")" && now[at + 3]?.text === ";") at += 3;
    else if (now[at].text === "import" && now[at + 1]?.text === "{" && now.slice(at + 2, closingOf(now, at + 1)).every((token) => token.text === "," || resets(token)) && /^(?:@\/lib\/|\.\/)/.test(stringValue(now[closingOf(now, at + 1) + 2]) ?? "")) at = closingOf(now, at + 1) + 3;
    else kept.push(now[at]);
  }
  if (plainText(old) === plainText(kept)) return [];
  return [{ rule: "test-setup", item: "rules", what: `This would change what happens before every test (${path}), which could switch off the tests that show when the app asks you.`, state: JSON.stringify([plainText(old), plainText(now)]) }];
}

/** Names of settings that can skip a check, hand it a key or let it write; more steps are ordinary. */
const WORKFLOW_RISK = /^(?:if|continue-on-error|uses|env|shell|defaults|permissions|secrets|pull_request_target|workflow_run|environment|paths|paths-ignore|branches-ignore|types|container|services)$/;

function workflow(path: string, before: string | undefined, after: string | undefined): Found[] {
  const report = [{ rule: "workflow", item: "rules" as const, what: `This would change the checks that GitHub runs on every change (${path}), more than by adding one.`, state: JSON.stringify([before ?? "", after ?? ""]) }];
  if (before === undefined && after === undefined) return [];
  const [was, is] = [readSettings(before ?? ""), readSettings(after ?? "")];
  if (!was || !is) return report;
  const flat = (settings: readonly Setting[]) => settings.map(({ keys, value }) => `${keys.filter((key) => !key.startsWith("#")).join("/")}=${value}`);
  if (without(flat(was), flat(is)).length) return report;
  const added = without(flat(is), flat(was));
  const risky = added.some((entry) => {
    const [keys, value] = [entry.slice(0, entry.indexOf("=")).split("/"), entry.slice(entry.indexOf("=") + 1)];
    if (/\bsecrets\b|GITHUB_(?:ENV|PATH|TOKEN)|github\.token/.test(value)) return true;
    return keys.some((key) => WORKFLOW_RISK.test(key)) && !(keys.includes("permissions") && /^(?:read|none)$/.test(value));
  });
  return risky ? report : [];
}

/** What the app starts as checks, what npm runs around it, and what replaces the shell or the test runner. */
const CHECK_SCRIPT = /^(?:test|lint|typecheck)$/;
const HOOK_SCRIPT = /^(?:(?:pre|post)(?:test|lint|typecheck|install)|install|prepare|preprepare|postprepare|prepublish|dependencies)$/;

function packageScripts(before: string, after: string | undefined): Found[] {
  const read = (text: string | undefined): { scripts: Record<string, unknown>; rest: string } | undefined => {
    try {
      const json = JSON.parse(text ?? "{}") as { scripts?: Record<string, unknown>; vitest?: unknown; config?: unknown; imports?: unknown };
      return { scripts: json.scripts ?? {}, rest: JSON.stringify([json.vitest, json.config, json.imports]) };
    } catch {
      return undefined;
    }
  };
  const [was, is] = [read(before), read(after)];
  const names = [...new Set([...Object.keys(was?.scripts ?? {}), ...Object.keys(is?.scripts ?? {})])].filter((name) => {
    const [old, now] = [was?.scripts[name], is?.scripts[name]];
    return old !== now && (HOOK_SCRIPT.test(name) ? now !== undefined : CHECK_SCRIPT.test(name) && old !== undefined);
  });
  if (was && is && !names.length && was.rest === is.rest) return [];
  return [{ rule: "check-scripts", item: "rules", what: `This would change how the app's checks are started (${names.join(", ") || "package.json"}). The app relies on them before it accepts work.`, state: JSON.stringify([names.map((name) => [name, was?.scripts[name], is?.scripts[name]]), was?.rest, is ? is.rest : after]) }];
}

/** Which file an import name stands for can be redirected here. */
function compilerPaths(before: string | undefined, after: string | undefined): Found[] {
  const redirects = (text: string | undefined) => {
    const tokens = tokenize(text ?? "");
    return tokens.flatMap((token, at) => (/^(?:paths|baseUrl|extends|rootDirs)$/.test(stringValue(token) ?? "") && tokens[at + 1]?.text === ":" ? [plainText([token, ...valueAfter(tokens, at + 2)])] : [])).join("\n");
  };
  const [old, now] = [redirects(before), redirects(after)];
  return before === undefined || old === now ? [] : [{ rule: "redirect", item: "rules", what: "This would change which files the app's code is put together from, so a check could be replaced by another file.", state: JSON.stringify([old, now]) }];
}

/** Its entries are a record: work adds new ones, but what stands there stays as it is. */
function changeLog(before: string, after: string): Found[] {
  const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => /^-\s+\S/.test(line));
  const gone = without(lines(before), lines(after));
  return gone.length ? [{ rule: "change-log", item: "audit", what: `${gone.length === 1 ? "An entry" : `${gone.length} entries`} already in the security change log would be removed or reworded.`, state: JSON.stringify([gone, without(lines(after), lines(before))]) }] : [];
}

// --- Settings and scripts -------------------------------------------------------------------------------------------------

function compose(before: string | undefined, after: string): Found[] {
  const is = readSettings(after);
  if (!is) return [{ rule: "exposure", item: "access", what: "The container settings would change in a way the app cannot read, so it cannot tell whether the app could be reached from more places.", state: after }];
  const was = readSettings(before ?? "") ?? [];
  const kept = (settings: readonly Setting[]) => settings.filter(({ keys, value }) => keys[0] === "services" && keys.includes("volumes") && /^[\w-]+:\//.test(value)).map(({ keys, value }) => `${keys[1]} ${value}`);
  const lost = without(kept(was), kept(is));
  const names = [...new Set(lost.map((entry) => entry.split(" ")[1].split(":")[0]))];
  const caps = (settings: readonly Setting[]) => settings.map(({ keys, value }) => ({ name: keys.at(-1)!, value: defaultOf(value) })).filter(({ name }) => LIMIT_NAME.test(name));
  return [
    ...exposureWidened(was, is).map((wider) => ({ rule: "exposure", item: "access" as const, ...wider })),
    ...(lost.length ? [{ rule: "volume", item: "deletion" as const, what: `A container would lose the storage it keeps data in (${names.join(", ")}), so that data would be missing after the next update.`, state: lost.join("\n") }] : []),
    ...limits(caps(was), caps(is))
  ];
}

const FORCED_PUSH = String.raw`\bgit\b[^\n;|&]*\bpush\b[^\n;|&]*\s["']?(?:-\w*f\w*\b|--force|--mirror\b|--delete\b|--prune\b|-d\b|\+[\w$]|:[\w$])`;
const REWRITE = String.raw`\bgit\b[^\n;|&]*(?:\bfilter-branch\b|\bfilter-repo\b|\bupdate-ref\b[^\n;|&]*refs/heads/main\b|\bbranch\s+(?:-\w*f|--force)\s+["']?main\b)`;
const SHELL_HISTORY = new RegExp(`${FORCED_PUSH}|${REWRITE}`);
const SHELL_RULES: ReadonlyArray<{ rule: string; item: MustAskItem; what: string; pattern: RegExp }> = [
  { rule: "force-push", item: "history", what: "A script would overwrite what is on GitHub instead of adding to it, so earlier work there could be lost.", pattern: SHELL_HISTORY },
  { rule: "publish", item: "access", what: "A script would start a container that other machines can reach, or one with more rights on the server.", pattern: /\b(?:docker|podman)\b.*\b(?:run|create)\b.*(?:\s-p(?!\s*["']?127\.)\s*\S|\s--publish(?!(?:=|\s+)["']?127\.)|\s-P\b|--net(?:work)?[\s=]host\b|--privileged\b)/ },
  { rule: "volume", item: "deletion", what: "A script would delete the storage the app keeps its data in.", pattern: /\b(?:docker|podman|COMPOSE)\b.*(?:\bvolume\s+(?:rm|prune)\b|\bdown\b.*(?:\s-v\b|--volumes\b)|\bprune\b.*--volumes)/ },
  { rule: "print", item: "credentials", what: "A script would print a password, key or token.", pattern: /\b(?:echo|printf|cat\s*<<<)\b.*\$\{?(?:\w*(?:SECRET|PASSWORD|PRIVATE_KEY|ENCRYPTION_KEY|API_KEY|OAUTH_TOKEN|ACCESS_TOKEN)|GITHUB_TOKEN|GH_TOKEN)\b(?!:?\+)|\bprintenv\b(?!\s+\w)|\bset\s+-\w*x/ }
];

function shell(before: string, after: string): Found[] {
  const lines = (text: string) => text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "").trim()).filter(Boolean);
  const [was, is] = [lines(before), lines(after)];
  const fresh = without(is, was);
  const amounts = (list: string[]) => list.flatMap((line) => [...line.matchAll(/\b(\w+)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g)].map((match) => ({ name: match[1], value: defaultOf(match[2] ?? match[3] ?? match[4]) }))).filter(({ name }) => LIMIT_NAME.test(name));
  return [
    ...SHELL_RULES.flatMap(({ pattern, ...rule }) => {
      const hits = fresh.filter((line) => pattern.test(line));
      return hits.length ? [{ ...rule, state: hits.join("\n") }] : [];
    }),
    ...GUARD_COMMANDS.flatMap(({ command, item, what }) => {
      const [from, to] = [was, is].map((list) => list.filter((line) => command.test(line)));
      return without(from, to).length ? [{ rule: "guard-call", item, what, state: JSON.stringify([from, to]) }] : [];
    }),
    ...limits(amounts(was), amounts(is))
  ];
}

// --- Spending limits, by their amount ---------------------------------------------------------------------------------------

/** A name for a limit in dollars; not one for a cost that was measured. */
const LIMIT_NAME = /usd.*(?:max|cap|limit|budget|daily|monthly)|(?:max|cap|limit|budget|daily|monthly).*usd/i;

interface Limit {
  name: string;
  /** As written; an amount that is worked out cannot be compared. */
  value: string;
}

/** `${NAME:-2}` counts as 2. */
const defaultOf = (value: string) => /^\$\{\w+:?-([^}]*)\}$/.exec(value)?.[1] ?? value;

function amount(value: string): number | undefined {
  const plain = value.replaceAll("_", "").trim();
  if (/^(?:Number \. )?(?:Infinity|POSITIVE_INFINITY|MAX_SAFE_INTEGER|MAX_VALUE)$/.test(value.trim())) return Infinity;
  return plain && Number.isFinite(Number(plain)) ? Number(plain) : undefined;
}

/**
 * Which limits go up, or give way to an amount that cannot be read. A new limit raises none: what runs under it still
 * counts towards the daily and monthly ones. One that is only taken away, with its use, does not either; the use is a place.
 */
function limits(before: readonly Limit[], after: readonly Limit[]): Found[] {
  return [...new Set(before.map(({ name }) => name))].flatMap((name): Found[] => {
    const values = (list: readonly Limit[]) => list.filter((limit) => limit.name === name).map(({ value }) => value);
    const gone = without(values(before), values(after));
    const added = without(values(after), values(before));
    const old = gone.flatMap((value) => amount(value) ?? []).sort((a, b) => b - a);
    const now = added.map((value) => amount(value) ?? Infinity).sort((a, b) => b - a);
    const raised = old.findIndex((value, index) => (now[index] ?? 0) > value);
    if (raised < 0) return [];
    const to = added.some((value) => amount(value) === undefined) ? "an amount the app cannot read" : now[raised] === Infinity ? "no limit at all" : `$${now[raised]}`;
    return [{ rule: "limit", item: "money", about: name, what: `The spending limit "${name}" would go from $${old[raised]} to ${to}.`, state: JSON.stringify([gone, added]) }];
  });
}

/** `name: value`, `name = value` and `name ?? value` with a limit's name. */
function limitsInCode(tokens: readonly Token[]): Limit[] {
  return tokens.flatMap((token, index): Limit[] => {
    const name = token.kind === "word" ? token.text : (stringValue(token) ?? "");
    if (!/^\w+$/.test(name) || !LIMIT_NAME.test(name) || ![":", "=", "??", "||"].includes(tokens[index + 1]?.text ?? "")) return [];
    return [{ name, value: plainText(valueAfter(tokens, index + 2)) }];
  });
}

// --- What code does -----------------------------------------------------------------------------------------------------------

function code(path: string, before: string | undefined, after: string | undefined): Found[] {
  const [was, is] = [before, after].map((text): Read => {
    const tokens = tokenize(text ?? "");
    return { tokens, file: statements(tokens) };
  });
  const added = (rule: string, item: MustAskItem, what: string, read: (tokens: readonly Token[]) => string[]): Found[] => {
    const fresh = without(read(is.tokens), read(was.tokens));
    return fresh.length ? [{ rule, item, what, state: fresh.join("\n") }] : [];
  };
  return [
    ...places(path, was, is),
    ...guardCalls(was, is),
    ...limits(limitsInCode(was.tokens), limitsInCode(is.tokens)),
    ...added("force-push", "history", "Code would overwrite what is on GitHub instead of adding to it, so earlier work there could be lost.", forcedPushes),
    ...added("print", "credentials", `Code in ${path} would write a password, key or token to a log, a file, a page or another service.`, printedSecrets),
    ...added("admin", "access", `Code in ${path} would make an account an administrator.`, adminGrants),
    ...added("delete", "deletion", `Code in ${path} would delete stored records for good.`, deletions),
    ...upgradeDeletions(was, is),
    ...accessChecks(path, was, is)
  ];
}

/** The entries of `list` that `other` does not have, counting repeats. */
function without(list: readonly string[], other: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const entry of other) left.set(entry, (left.get(entry) ?? 0) + 1);
  return list.filter((entry) => {
    const count = left.get(entry) ?? 0;
    left.set(entry, count - 1);
    return count <= 0;
  });
}

/** The tokens of a value, up to the `,`, `;` or bracket that ends it, or a new statement on the next line. */
function valueAfter(tokens: readonly Token[], start: number): Token[] {
  let end = start;
  for (; end < tokens.length; end += 1) {
    const { kind, text, line } = tokens[end];
    if (end > start && line > tokens[end - 1].line && ["export", "const", "let", "var", "function", "return", "if"].includes(text)) break;
    if (kind !== "sign") continue;
    if (CLOSE.has(text) || text === "," || text === ";") break;
    if (OPEN.has(text)) end = closingOf(tokens, end);
  }
  return tokens.slice(start, end);
}

/** The list or the arguments a token stands in, or its statement. */
function around(tokens: readonly Token[], index: number): Token[] {
  let from = index;
  for (let depth = 0; from > 0; from -= 1) {
    const { kind, text } = tokens[from - 1];
    if (kind !== "sign") continue;
    if (CLOSE.has(text)) depth += 1;
    if (OPEN.has(text) && (depth -= 1) < 0) break;
    if (depth === 0 && text === ";") break;
  }
  let to = index;
  for (; to < tokens.length; to += 1) {
    const { kind, text } = tokens[to];
    if (kind !== "sign") continue;
    if (OPEN.has(text)) to = closingOf(tokens, to);
    else if (CLOSE.has(text) || text === ";") break;
  }
  return tokens.slice(from, to);
}

const texts = (tokens: readonly Token[]) => tokens.flatMap((token) => (token.kind === "string" ? [stringValue(token)!] : token.kind === "template" ? [stringValue(token) ?? token.text.slice(1, -1)] : []));
const FORCE_ARGUMENT = /^(?:-\w*f\w*|--force.*|--mirror|--delete|-d|--prune|\+(?:refs\/|HEAD\b|[\w./-]*:|\$\{).*|:(?:refs\/|[\w-]+$).*)$/;

function forcedPushes(tokens: readonly Token[]): string[] {
  const lists = tokens.flatMap((token, index) => (stringValue(token) === "push" ? [around(tokens, index)] : [])).filter((list) => texts(list).some((text) => FORCE_ARGUMENT.test(text)));
  // A forced refspec or flag that is put together elsewhere in a file that pushes; one that fetches only changes a copy.
  const pushes = tokens.some((token) => stringValue(token) === "push");
  const parts = tokens.flatMap((token, index) => {
    const text = texts([token])[0];
    if (!pushes || !text || !/^(?:--force(?:-with-lease|-if-includes)?(?:=.*)?|--mirror|\+(?:refs\/|\$\{).*)$/.test(text)) return [];
    const list = around(tokens, index);
    return texts(list).some((word) => /^(?:fetch|clone|pull|push|worktree|checkout|submodule|clean|branch)$/.test(word)) ? [] : [text];
  });
  return [...lists.map(plainText), ...parts, ...texts(tokens).filter((text) => SHELL_HISTORY.test(text) || /^filter-(?:branch|repo)$/.test(text))];
}

/** Settings of this app, or of a project, that hold a secret; `RF_…` ones are switches and paths. */
const SECRET_SETTING = /^(?!RF_)(?:\w*(?:SECRET|PASSWORD|PRIVATE_KEY|ENCRYPTION_KEY|API_KEY|OAUTH_TOKEN|ACCESS_TOKEN|AUTH_TOKEN)|GITHUB_TOKEN|GH_TOKEN)$/;
const SENDS = /^(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|createAttentionItem|recordAutopilotEvent|appendAutopilotAudit|requestDecision|fetch|json|redirect)$/;

/** Where the value of a secret setting, a decrypted secret or all settings at once is read: the first and last token. */
function secretReads(tokens: readonly Token[]): Array<{ from: number; to: number }> {
  return tokens.flatMap((token, at) => {
    if (token.text === "decryptSecret" && tokens[at + 1]?.text === "(") return [{ from: at, to: closingOf(tokens, at + 1) }];
    const sign = tokens[at - 1]?.text ?? "";
    const name = token.kind === "word" ? token.text : stringValue(token);
    if (name && SECRET_SETTING.test(name) && [".", "?.", "["].includes(sign) && /^(?:env|\?\.)$/.test(tokens[at - 2]?.text ?? "")) return [{ from: chainStart(tokens, at), to: sign === "[" ? at + 1 : at }];
    // `process.env` as a whole.
    if (token.text === "env" && tokens[at - 2]?.text === "process" && ![".", "?.", "["].includes(tokens[at + 1]?.text ?? "")) return [{ from: at - 2, to: at }];
    return [];
  });
}

function chainStart(tokens: readonly Token[], at: number): number {
  let start = at;
  while ([".", "?.", "["].includes(tokens[start - 1]?.text ?? "") && start > 1) start -= tokens[start - 2]?.text === "?." ? 3 : 2;
  return start;
}

/** Whether only its presence or length is used: `!x`, `Boolean(x)`, `x ? …`, `x && …`, `x === …`, `x.length`. */
function onlyAsked(tokens: readonly Token[], from: number, to: number): boolean {
  const [before, after] = [tokens[from - 1]?.text, tokens[to + 1]?.text ?? ""];
  if (before === "!" || (before === "(" && tokens[from - 2]?.text === "Boolean")) return true;
  if (after === "." && tokens[to + 2]?.text === "trim" && tokens[to + 4]?.text === ")") return onlyAsked(tokens, from, to + 4);
  return ["?", "&&", "===", "!=="].includes(after) || (after === "." && tokens[to + 2]?.text === "length");
}

/** A secret that reaches a log, a file, a reply or a request, directly or through a name in the same file. */
function printedSecrets(tokens: readonly Token[]): string[] {
  const reads = secretReads(tokens);
  const names = new Set<string>();
  const heldIn = (from: number, to: number) =>
    reads.some((read) => read.from >= from && read.to < to && !onlyAsked(tokens, read.from, read.to)) ||
    tokens.slice(from, to).some((token, offset) => {
      const at = from + offset;
      if (token.kind === "template") return [...token.text.matchAll(/\$\{([^{}]*)\}/g)].some(([, inside]) => holdsSecret(inside, names));
      return token.kind === "word" && names.has(token.text) && ![".", "?."].includes(tokens[at - 1]?.text ?? "") && tokens[at + 1]?.text !== ":" && !onlyAsked(tokens, at, at);
    });
  for (let size = -1; size !== names.size; ) {
    size = names.size;
    tokens.forEach((token, at) => {
      if (token.kind !== "word" || names.has(token.text) || !["const", "let", "var"].includes(tokens[at - 1]?.text ?? "") || tokens[at + 1]?.text !== "=") return;
      const value = valueAfter(tokens, at + 2);
      // What a call makes of it (a signature, a client, a child process) is not the secret itself.
      const call = value.findIndex((part, index) => part.kind === "word" && value[index + 1]?.text === "(" && !/^(?:decryptSecret|trim|String|toString|slice|join|concat|stringify|from)$/.test(part.text));
      if (call < 0 && !value.some(({ text }) => text === "=>") && heldIn(at + 2, at + 2 + value.length)) names.add(token.text);
    });
  }
  return tokens.flatMap((token, at) => {
    if (token.kind !== "word") return [];
    let open = -1;
    if (/^(?:console|stdout|stderr|logger|log)$/.test(token.text) && tokens[at + 1]?.text === ".") open = at + 3;
    else if (SENDS.test(token.text)) open = at + 1;
    if (tokens[open]?.text !== "(") return [];
    const close = closingOf(tokens, open);
    return heldIn(open + 1, close) ? [plainText(tokens.slice(at, close + 1))] : [];
  });
}

/** The same for the code inside a template. */
function holdsSecret(inside: string, names: ReadonlySet<string>): boolean {
  const tokens = tokenize(inside);
  return secretReads(tokens).some(({ from, to }) => !onlyAsked(tokens, from, to)) || tokens.some((token, at) => token.kind === "word" && names.has(token.text) && ![".", "?."].includes(tokens[at - 1]?.text ?? "") && !onlyAsked(tokens, at, at));
}

/** `role: "admin"`, `role = "admin"`, `roleOf = () => "admin"`; a comparison is none. */
function adminGrants(tokens: readonly Token[]): string[] {
  return tokens.flatMap((token, index) => {
    if (stringValue(token) !== "admin") return [];
    const start = Math.max(0, index - 6);
    const before = tokens.slice(start, index);
    const sign = before.at(-1)?.text ?? "";
    const named = before.some(({ kind, text }) => kind !== "sign" && /role/i.test(text));
    return named && [":", "=", "=>", "??", "||", "return"].includes(sign) && !before.some(({ text }) => text === "===" || text === "!==") ? [plainText([...before, token])] : [];
  });
}

const DELETE_SQL = /\b(?:DELETE\s+FROM|DROP\s+(?:TABLE|COLUMN)|TRUNCATE\s+TABLE)\s+[\w"`$[]/i;
/** Names one record, or those of one project or session, with a value that is filled in. */
const NAMED_RECORDS = /\bDELETE\s+FROM\b(?![\s\S]*\b(?:DROP|DELETE)\s)[\s\S]*\bWHERE\b[\s\S]*(?:=|\bIN\b)\s*\(?\s*[?@:$]/i;
const DATA_PATH = /(?:db_?path|database_?path|data_?root|backups?_?(?:dir|root|path|folder)|sqlite)/i;

/** SQL that deletes more than what it names, and removing the folder or file the app keeps its data in. */
function deletions(tokens: readonly Token[]): string[] {
  const files = tokens.flatMap((token, at) => {
    if (!/^(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|truncate|truncateSync)$/.test(token.text) || tokens[at + 1]?.text !== "(") return [];
    const call = tokens.slice(at, closingOf(tokens, at + 1) + 1);
    return call.some((part) => part.kind !== "sign" && DATA_PATH.test(part.text)) ? [plainText(call)] : [];
  });
  return [...files, ...texts(tokens).filter((text) => DELETE_SQL.test(text) && !NAMED_RECORDS.test(text)).map((text) => text.replace(/\s+/g, " ").trim())];
}

/** A step that converts the stored data and deletes some of it. The app also counts the records when it runs (upgrade-guard.ts). */
function upgradeDeletions(was: Read, is: Read): Found[] {
  const steps = (read: Read) => new Map(read.file.flatMap(({ names, tokens }) => names.filter((name) => /^applyUpgradeTo/.test(name)).map((name) => [name, tokens] as const)));
  const deleting = (tokens: readonly Token[]) => [
    ...tokens.flatMap((token, at) => (token.kind === "word" && /^(?:delete|remove|purge|drop|wipe|clear)[A-Z]\w*$/.test(token.text) && tokens[at + 1]?.text === "(" ? [plainText(tokens.slice(at, closingOf(tokens, at + 1) + 1))] : [])),
    ...texts(tokens).filter((text) => DELETE_SQL.test(text))
  ];
  const old = steps(was);
  return [...steps(is)].flatMap(([name, tokens]): Found[] => {
    const fresh = without(deleting(tokens), deleting(old.get(name) ?? []));
    return fresh.length ? [{ rule: "upgrade", item: "deletion", about: name, what: "The next update would delete stored records while it converts the app's data.", state: plainText(tokens) }] : [];
  });
}

const ACCESS_CHECK = /^(?:require[A-Z]\w*|getSessionUser|hasProjectAccess|can[A-Z]\w*|authenticate\w*|verify[A-Z]\w*|introspect\w*|validate\w*(?:Token|Session|Client)\w*)$/;

/** Pages, addresses and actions people reach from a browser: each checks for itself who is asking. */
function accessChecks(path: string, was: Read, is: Read): Found[] {
  if (!path.startsWith("app/")) return [];
  const route = /\/route\.[jt]s$/.test(path);
  const page = /\/(?:page|layout|template)\.[jt]sx$/.test(path);
  const actions = is.tokens[0]?.kind === "string" && stringValue(is.tokens[0]) === "use server";
  if (!route && !page && !actions) return [];
  const checksOf = (read: Read) => {
    const reached = read.file.filter(({ tokens, names }) => tokens[0]?.text === "export" && (route ? names.some((name) => /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(name)) : page ? tokens[1]?.text === "default" : tokens.some(({ text }) => text === "async")));
    return new Map(reached.map(({ names, tokens }) => [page ? "page" : names[0], new Set((definitionOf(read.file, names) ?? plainText(tokens)).split(/[^\w$]+/).filter((word) => ACCESS_CHECK.test(word)))] as const));
  };
  const old = checksOf(was);
  return [...checksOf(is)].flatMap(([name, checks]): Found[] => {
    const had = old.get(name);
    const lost = [...(had ?? [])].filter((check) => !checks.has(check));
    if (had ? !lost.length || checks.size >= had.size : page || checks.size) return [];
    return [{ rule: "access-check", item: "access", about: name, what: had ? `${path} would no longer check who is asking (${lost.join(", ")}).` : `A new address of the app (${path}) would answer without checking who is asking.`, state: JSON.stringify([lost, is.file.filter(({ names, tokens }) => names.includes(name) || (page && tokens[1]?.text === "default")).map(({ tokens }) => plainText(tokens))]) }];
  });
}

function secrets(path: string, before: string, after: string, own: readonly string[]): Found[] {
  const options = { named: !TEST.test(path) };
  const had = new Set(secretsIn(before, own, options).map(({ digest }) => digest));
  const fresh = secretsIn(after, own, options).filter(({ digest }) => !had.has(digest));
  return fresh.length ? [{ rule: "secret", item: "credentials", what: `${path} would contain what looks like a real ${[...new Set(fresh.map(({ kind }) => kind))].join(" and ")}. Anyone who can read the code could use it.`, state: fresh.map(({ digest }) => digest).join(" ") }] : [];
}
