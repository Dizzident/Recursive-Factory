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

import { countCronRuns } from "@/lib/cron";

import { countedLines, DEPLOY } from "./deploy-script";
import { exposureWidened } from "./exposure";
import type { MustAskItem } from "./items";
import { isTestFile } from "./modules";
import { ADMIN_PAGE, GIVES_ACCESS, GUARD_ANSWERS, GUARD_CALLS, GUARD_COMMANDS, isWholeFile, PLACES, TEST_HELPER, WHOLE_FILES } from "./places";
import type { Place } from "./places";
import { secretsIn } from "./secret-values";
import { commandsIn, FORCED_COMMAND, gitCommand } from "./shell";
import { CLOSE, closingOf, declarationOf, definitionOf, endChange, FileTooBusy, limitWork, OPEN, plainText, startChange, statements, stringValue, tokenize, worked } from "./source";
import type { Statement, Token } from "./source";
import { lossesFingerprint, readLosses, UPGRADE_LOSSES_FILE } from "./upgrade-losses";
import { readSettings } from "./yaml";
import type { Setting } from "./yaml";

export interface MustAskEffect {
  item: MustAskItem;
  /** The check and what it is about, stable across versions of the same work. */
  key: string;
  /**
   * One plain sentence for a person who does not program: what would happen. No file, name in the code or commit
   * (`detail` has those), and never the value of a secret or of a setting of the server.
   */
  what: string;
  /** Where exactly, for the details a person can open: files, names in the code, containers. Not shown as the question. */
  detail?: string;
  /** Of exactly this effect, before and after: an approval counts for this value only. */
  fingerprint: string;
  /** `path#name` of the changed places, only when the owners may settle a change to every one of them (settle.ts). */
  settle?: string[];
  /** The changed file it is about. Absent in records written before it was stored, and for a change that could not be read at all. */
  path?: string;
  /**
   * Of a reason a merge is held for (lib/must-ask/hold-reasons.ts): what its fingerprint is made of besides its key, such
   * as the kinds and files an owner's escalation names. Absent in records written before it was stored.
   */
  salt?: string[];
}

export interface FileVersion {
  /** Git's mode: `120000` for a link (its text is where it points), `160000` for a submodule. */
  mode: string;
  /** Git's name for exactly this content. */
  id?: string;
  /** Undefined when it could not be read. */
  text?: string;
}

export interface ChangedFile {
  path: string;
  before?: FileVersion;
  after?: FileVersion;
  /** The history before the change never had a file here. Not set when that is not known, or was not looked up. */
  isNew?: boolean;
  /** Other files, after the change, that an import of the same name could mean (modules.ts). Only looked up for a file that was not there. */
  sameName?: string[];
  /** A deploy or the updater runs it, on the server or in the app's container, before or after the change (deploy-script.ts). */
  onServer?: boolean;
}

/** What one check found in one file. */
interface Found {
  rule: string;
  item: MustAskItem;
  about?: string;
  what: string;
  /** Names in the code, settings or containers it is about, for the details only (`MustAskEffect.detail`). */
  detail?: string;
  /** What the approval is for. */
  state: string;
  /** Instead of the one made of the key and the state. */
  fingerprint?: string;
  settle?: string[];
}

interface Read {
  tokens: Token[];
  file: Statement[];
}

const LINK = "120000";
const SUBMODULE = "160000";
const SCRIPT = /\.[cm]?[jt]sx?$/i;
const SHELL = /(?:\.(?:sh|bash|zsh|fish|py|pl|rb)|(?:^|\/)(?:Dockerfile|Makefile)[^/]*)$/i;
/** Files that can hold a page's tags. */
const PAGES = /\.(?:[jt]sx|[cm]?js)$/i;
const COMPOSE = /(?:^|\/)(?:docker-)?compose[^/]*\.ya?ml$/i;
const WORKFLOW = /^\.github\/(?:workflows|actions)\//i;
const PACKAGE = /(?:^|\/)package\.json$/;
const COMPILER = /^(?:tsconfig|jsconfig)[^/]*\.json$/;
const CHANGE_LOG = "docs/security/change-log.md";
const LOCK = /(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/;
/** Tests act on data of their own, never on the app's. A test's name on a file beside the app's code makes it none: the app could import it. */
const TEST = /^(?:tests?|__tests__)\//i;

/**
 * Each file is read with an allowance of its own (`MAX_STEPS`, lib/must-ask/source.ts): one that uses it up is a file
 * that could not be read, by its name, and the others are read as usual; what compares across files (a file gone in the
 * same change) stays over the whole change. All files together have only a wide upper bound (`MAX_CHANGE_STEPS`), past
 * which the whole change could not be read (it throws). What a file was found to do is remembered by everything it is
 * worked out from (`fileKey`), so that the same file in the same change is read once.
 */
export function mustAskEffects(files: readonly ChangedFile[], ownSecrets: readonly string[] = []): MustAskEffect[] {
  const effects: MustAskEffect[] = [];
  for (const step of effectsInSteps(files, ownSecrets)) effects.push(...step);
  return effects;
}

/** `mustAskEffects`, letting other work of the app run between files once a file took longer than `slice` ms. */
export async function mustAskEffectsInTurns(files: readonly ChangedFile[], ownSecrets: readonly string[] = [], slice = 20): Promise<MustAskEffect[]> {
  const effects: MustAskEffect[] = [];
  let since = Date.now();
  for (const step of effectsInSteps(files, ownSecrets)) {
    effects.push(...step);
    if (Date.now() - since >= slice) {
      await new Promise((resolve) => setImmediate(resolve));
      since = Date.now();
    }
  }
  return effects;
}

/**
 * The effects of one file after another, and then what only shows over the whole change (`acrossFiles`). The change's
 * count goes on across its files, and runs only while one of them is read (`counted`), so that nothing else the app does
 * while the generator waits between two files counts. Each change keeps its own tokens (`tokenized`), set only while it
 * is read, so that two changes read in turns never share or clear each other's.
 */
function* effectsInSteps(files: readonly ChangedFile[], ownSecrets: readonly string[]): Generator<MustAskEffect[]> {
  // What a file that is gone did already is not new in the file it moved to. One that cannot be read in its allowance
  // is a file that could not be read, and counts as nothing gone (so nothing is excused by it).
  const busy = new Set<string>();
  const gone: Token[] = [];
  const goneIds: unknown[] = [];
  const total = { done: 0 };
  const tokens = new Map<string, Token[]>();
  const counted = <T>(run: () => T): T => {
    startChange(total.done);
    tokenized = tokens;
    try {
      return run();
    } finally {
      tokenized = new Map();
      total.done = endChange();
    }
  };
  counted(() => {
    for (const { path, before, after } of files) {
      if (before?.text === undefined || after || !SCRIPT.test(path) || TEST.test(path)) continue;
      try {
        limitWork();
        gone.push(...tokensOf(path, before.text));
        goneIds.push([path, textHash(before.text)]);
      } catch (error) {
        if (!(error instanceof FileTooBusy)) throw error;
        busy.add(path);
      }
    }
  });
  const secrets = ownSecrets.length ? createHash("sha256").update(JSON.stringify(ownSecrets)).digest("hex") : "";
  const goneKey = JSON.stringify(goneIds);
  const each: MustAskEffect[] = [];
  const unread = new Set(busy);
  for (const file of files) {
    const found = busy.has(file.path) ? tooBusy(file) : counted(() => foundIn(file, files, ownSecrets, gone, secrets, goneKey));
    if (found.some(({ rule }) => rule === "unread")) unread.add(file.path);
    const effects = shaped(file, found);
    each.push(...effects);
    yield effects;
  }
  // Each compared file's tokens first, with its own allowance as in its own check, so that the comparison below costs the
  // same whether a file was read now or remembered (`FOUND`): a judgement made again never asks where the first did not.
  for (const file of files) {
    if (unread.has(file.path) || !SCRIPT.test(file.path) || TEST.test(file.path)) continue;
    try {
      counted(() => {
        limitWork();
        for (const version of [file.before, file.after]) if (version?.text !== undefined) tokensOf(file.path, version.text);
      });
      // A turn for other work of the app after each file, as in the loop above (review of the join at 04ae269d).
      yield [];
    } catch (error) {
      if (!(error instanceof FileTooBusy)) throw error;
      unread.add(file.path);
      yield shaped(file, tooBusy(file));
    }
  }
  // Across files (review of e50a1872), with one file's allowance for the whole comparison, leaving out the files that
  // could not be read, which ask already. A comparison that uses it up is a change that could not be read as a whole.
  yield counted(() => {
    try {
      limitWork();
      return acrossFiles(files.filter(({ path }) => !unread.has(path)), each);
    } catch (error) {
      if (!(error instanceof FileTooBusy)) throw error;
      return [{ item: "rules" as const, key: ACROSS_FILES_KEY, what: ACROSS_FILES_WHAT, fingerprint: createHash("sha256").update(JSON.stringify(["across-files", files.map(({ path, before, after }) => [path, before?.id ?? before?.text ?? null, after?.id ?? after?.text ?? null])])).digest("hex").slice(0, 32) }];
    }
  });
}

/** What a file was found to do, as effects on the must-ask list. */
function shaped(file: ChangedFile, found: readonly Found[]): MustAskEffect[] {
  return found.map(({ rule, item, about, what, detail, state, fingerprint, settle }) => {
    const key = `${rule}:${file.path}${about ? `#${about}` : ""}`;
    // A check that names no place in the file says only what was added: the whole file stands for where it was added,
    // so that a yes does not count for the same lines put elsewhere in it (decision 0062).
    const where = about ? [] : [file.after?.id ?? file.after?.text ?? null];
    return { item, key, what, ...(detail ? { detail } : {}), fingerprint: fingerprint ?? createHash("sha256").update(JSON.stringify([key, state, ...where])).digest("hex").slice(0, 32), ...(settle ? { settle } : {}), path: file.path };
  });
}

/** What one file was found to do, with its own allowance; a file that used it up is one that could not be read. */
function foundIn(file: ChangedFile, files: readonly ChangedFile[], ownSecrets: readonly string[], gone: readonly Token[], secrets: string, goneKey: string): Found[] {
  try {
    limitWork();
    const replaced = Boolean(file.isNew && replacesOne(file, files));
    const key = fileKey(file, replaced, secrets, goneKey);
    const known = key === undefined ? undefined : FOUND.get(key);
    if (known) {
      // The newest used last: the oldest is forgotten first.
      FOUND.delete(key!);
      FOUND.set(key!, known);
      return known;
    }
    const found = checkFile(replaced ? { ...file, isNew: false } : file, ownSecrets, gone);
    remember(key, found);
    return found;
  } catch (error) {
    if (!(error instanceof FileTooBusy)) throw error;
    const found = tooBusy(file);
    remember(fileKey(file, false, secrets, goneKey), found);
    return found;
  }
}

/** What a file that could not be read in its allowance is said to do. Reading it again gives the same: it is remembered. */
/**
 * A comparison of the changed files with each other that used up its allowance (`effectsInSteps`). Like a file too busy
 * to read, it is done the same way each time, so trying again does not help, and it belongs to no one file or piece of
 * work: the day's question recommends no undo for it (`plainPart`, `raiseFor` in main-door.ts).
 */
export const ACROSS_FILES_KEY = "unread:change#across-files";
export const ACROSS_FILES_WHAT = "The app could not finish comparing the changed files with each other, so it cannot tell whether the change does something that needs you.";
export const TOO_BUSY_WHAT = "The app could not finish reading one of the changed files, so it cannot tell whether the change does something that needs you.";

function tooBusy(file: ChangedFile): Found[] {
  return [{ rule: "unread", item: "rules", what: TOO_BUSY_WHAT, state: JSON.stringify(["too-busy", ...[file.before, file.after].map((version) => version && [version.mode, version.id ?? version.text])]) }];
}

/** What files were found to do, by `fileKey`; at most MAX_FOUND, the least recently used forgotten first. */
const FOUND = new Map<string, Found[]>();
const MAX_FOUND = 20_000;

function remember(key: string | undefined, found: Found[]): void {
  if (key === undefined) return;
  FOUND.set(key, found);
  while (FOUND.size > MAX_FOUND) FOUND.delete(FOUND.keys().next().value!);
}

/**
 * Everything one file's checks are worked out from: its path, each version's mode, object id and the text that was read
 * (as a hash; not the object id alone, since a forged object could be read once and its verdict kept for the real one),
 * whether it is new or went on from a file gone in the same change, the other files of the same name, whether a deploy
 * runs it, the app's own secrets (as a hash) and the texts of the files gone in the same change. Nothing else of a project
 * is read, so one project's verdict is the same in another. Undefined where a version has no object id, so that nothing
 * is remembered for it.
 */
function fileKey(file: ChangedFile, replaced: boolean, secrets: string, goneKey: string): string | undefined {
  const versions = [file.before, file.after];
  if (versions.some((version) => version && !version.id)) return undefined;
  return JSON.stringify([file.path, ...versions.map((version) => version && [version.mode, version.id, version.text === undefined ? null : textHash(version.text)]), Boolean(file.isNew), replaced, file.sameName ?? null, Boolean(file.onServer), secrets, goneKey]);
}

const textHash = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * What only shows over the whole change, where something moves from one file to another (decision 0062): a limit raised
 * under the same name in another file, and a page, address or action that is gone while a new one checks less. Each
 * file's own check already compares what stays in it; these ask only for what it did not.
 */
function acrossFiles(files: readonly ChangedFile[], each: readonly MustAskEffect[]): MustAskEffect[] {
  const readable = files.filter(({ path, before, after }) => SCRIPT.test(path) && !TEST.test(path) && [before, after].every((version) => !version || version.text !== undefined));
  const reads = readable.map((file) => ({ file, was: readOf(file.path, file.before?.text), is: readOf(file.path, file.after?.text) }));
  const effect = (rule: string, item: MustAskItem, path: string, about: string, what: string, detail: string, state: string): MustAskEffect => {
    const key = `${rule}:${path}#${about}`;
    return { item, key, what, detail, fingerprint: createHash("sha256").update(JSON.stringify([key, state])).digest("hex").slice(0, 32), path };
  };
  // Limits (review of e50a1872): each limit new in a file against each one of that name that left another file in the same
  // change. The largest rise is told; a lowering or an unrelated file elsewhere cannot hide it. What a file's own check
  // asks about that name in that file is not asked again.
  const raisedHere = new Set(each.filter(({ key }) => key.startsWith("limit:")).map(({ key }) => key));
  const perFile = reads.map(({ file, was, is }) => ({ path: file.path, was: limitsInCode(was.tokens), is: limitsInCode(is.tokens) }));
  const moved = perFile.flatMap((here) => {
    const added = here.is.filter((limit) => !here.was.some((old) => old.name === limit.name && old.value === limit.value));
    return [...new Set(added.map(({ name }) => name))].flatMap((name) => {
      if (raisedHere.has(`limit:${here.path}#${name}`)) return [];
      const left = perFile.filter((other) => other.path !== here.path).flatMap((other) => other.was.filter((limit) => limit.name === name && !other.is.some((kept) => kept.name === name && kept.value === limit.value)));
      const lowest = left.flatMap(({ value }) => amount(value) ?? []).sort((one, other) => one - other)[0];
      if (lowest === undefined) return [];
      // Only amounts the app can read are compared: one worked out from others says nothing of a rise by itself.
      const values = added.filter((limit) => limit.name === name).map(({ value }) => value);
      const highest = values.flatMap((value) => amount(value) ?? []).sort((one, other) => other - one)[0];
      if (highest === undefined || highest <= lowest) return [];
      const counted = COUNT_NAME.test(name) || COUNTED_IN_STEPS.test(name);
      const unit = counted ? "" : "$";
      const to = highest === Infinity ? "no limit at all" : `${unit}${highest}`;
      return [effect("limit-moved", "money", here.path, name, `A ${counted ? "limit" : "spending limit"} would go from ${unit}${lowest} to ${to}. It leaves another file in the same change and comes back here.`, `${name} in ${here.path}`, JSON.stringify([lowest, values]))];
    });
  });
  // Pages, addresses and actions: one that is gone, and one that is new in the same change, of the same kind, where they go
  // together (review of e50a1872): the same file, the same action's name, or mostly the same lines. A check in a layout
  // above a page, as the change leaves it, counts for the page. Two that only stand side by side in one folder are told as
  // what the app saw, not as one replacing the other.
  const texts = new Map(reads.map(({ file }) => [file.path, { was: file.before?.text ?? "", is: file.after?.text ?? "" }]));
  const parts = (side: "was" | "is") =>
    reads.flatMap(({ file, was, is }) => {
      const read = side === "was" ? was : is;
      const kind = accessKind(file.path, read);
      return [...reachedChecks(kind, read)].map(([name, checks]) => ({ path: file.path, kind: kind!, name, checks }));
    });
  const [before, after] = [parts("was"), parts("is")];
  const folder = (path: string) => path.slice(0, path.lastIndexOf("/") + 1);
  const layoutChecks = (path: string) => {
    const above = after.filter((part) => part.kind === "page" && /\/layout\.[jt]sx$/.test(part.path) && part.path !== path && folder(path).startsWith(folder(part.path)));
    return new Map(above.flatMap(({ checks }) => [...checks]));
  };
  const same = (a: { path: string; name: string }, b: { path: string; name: string }) => a.path === b.path && a.name === b.name;
  const gone = before.filter((part) => part.checks.size && !after.some((other) => same(part, other)));
  const added = after.filter((part) => !before.some((other) => same(part, other)));
  const together = (old: (typeof before)[number], part: (typeof after)[number]): "replaced" | "beside" | undefined => {
    if (old.path === part.path || (old.kind === "actions" && old.name === part.name) || mostlySame(texts.get(old.path)!.was, texts.get(part.path)!.is)) return "replaced";
    return folder(old.path) === folder(part.path) ? "beside" : undefined;
  };
  const weaker = added.flatMap((part) => {
    const checks = part.kind === "page" ? new Map([...layoutChecks(part.path), ...part.checks]) : part.checks;
    const pairs = gone.filter(({ kind }) => kind === part.kind).flatMap((old) => {
      const how = together(old, part);
      const lost = how ? lostChecks(old.checks, checks) : [];
      return how && lost.length ? [{ how, lost }] : [];
    });
    if (!pairs.length) return [];
    const lost = [...new Set(pairs.flatMap((pair) => pair.lost))];
    const what = pairs.some(({ how }) => how === "replaced")
      ? "A page or address of the app would be replaced by one that checks less strictly who is asking."
      : "A page or address of the app that checked who is asking would go, and another one beside it would come that checks less strictly.";
    return [effect("access-moved", "access", part.path, part.name, what, `${part.path}: ${lost.join(", ")}`, JSON.stringify([lost, [...checks]]))];
  });
  // What a file's own check already asks about is not asked again.
  return [...moved, ...weaker.filter(({ path, key }) => !each.some((own) => own.path === path && own.key === `access-check:${key.slice("access-moved:".length)}`))];
}

function readOf(path: string, text: string | undefined): Read {
  const tokens = tokensOf(path, text);
  return { tokens, file: statements(tokens) };
}

/** Whether two texts are mostly the same: more than half of the longer one's lines, braces and the like left out, are in both. */
function mostlySame(one: string, other: string): boolean {
  const lines = (text: string) => new Set(text.split("\n").map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line)));
  const [a, b] = [lines(one), lines(other)];
  if (!a.size || !b.size) return false;
  worked(a.size + b.size);
  return [...a].filter((line) => b.has(line)).length * 2 > Math.max(a.size, b.size);
}

/** Whether a file that is gone in the same change went on as this one: at least half of the shorter one's lines are in the other. */
function replacesOne(file: ChangedFile, files: readonly ChangedFile[]): boolean {
  const lines = (text = "") => text.split("\n").map((line) => line.trim()).filter(Boolean);
  const own = new Set(lines(file.after?.text));
  return files.some(({ before, after }) => {
    if (!before || after) return false;
    if (before.text === undefined) return true;
    worked(before.text.length + own.size);
    const old = new Set(lines(before.text));
    return [...old].filter((line) => own.has(line)).length * 2 >= Math.min(old.size, own.size);
  });
}

/** The tokens of each text read in one call of `mustAskEffects`, so that a text read again counts once. Never changed in place. */
let tokenized = new Map<string, Token[]>();
const tokensOf = (path: string, text: string | undefined) => {
  const pages = PAGES.test(path);
  const key = `${pages ? "p" : "s"}\u0000${text ?? ""}`;
  const known = tokenized.get(key);
  if (known) return known;
  const tokens = tokenize(text ?? "", { pages });
  tokenized.set(key, tokens);
  return tokens;
};

function checkFile(file: ChangedFile, ownSecrets: readonly string[], gone: readonly Token[]): Found[] {
  const { path } = file;
  const [before, after] = [file.before?.text, file.after?.text];
  const script = SHELL.test(path) || (!SCRIPT.test(path) && [before, after].some((text) => text?.startsWith("#!")));
  if (file.after && file.after.mode !== file.before?.mode && [LINK, SUBMODULE].includes(file.after.mode)) {
    return [{ rule: "link", item: "rules", what: "A file would only point to other files, so the app could no longer tell which code or settings are used there.", state: JSON.stringify(file.after) }];
  }
  // Whatever the file is, and also when only what it was before cannot be read: the change is unknown then.
  if ([file.before, file.after].some((version) => version && version.mode !== SUBMODULE && version.text === undefined)) {
    return [{ rule: "unread", item: "rules", what: "The app could not read one of the changed files, so it cannot tell whether the change does something that needs you.", state: JSON.stringify([file.before, file.after].map((version) => version && [version.mode, version.id ?? version.text])) }];
  }
  const found = [...wholeFile(path, before, after, file.isNew), ...(after === undefined ? [] : secrets(path, before ?? "", after, ownSecrets))];
  if (ENV_FILE.test(path) && after !== undefined) found.push(...envPasswords(before ?? "", after));
  if (file.before === undefined && file.sameName?.length && !isTestFile(path)) found.push(...replaces(path, after, file.sameName));
  if (TEST_HELPER.test(path)) found.push(...testSetup(path, before, after));
  if (WORKFLOW.test(path)) found.push(...workflow(path, before, after));
  if (TEST.test(path)) return found;
  if (path === CHANGE_LOG) found.push(...changeLog(before ?? "", after ?? ""));
  if (path === UPGRADE_LOSSES_FILE) found.push(...upgradeLosses(before, after));
  if (PACKAGE.test(path) && before !== undefined) found.push(...packageScripts(before, after));
  if (PACKAGE.test(path)) found.push(...shell(scriptLines(before), scriptLines(after)));
  if (PACKAGE.test(path) || LOCK.test(path)) found.push(...librarySources(path, before, after));
  if (COMPILER.test(path)) found.push(...compilerPaths(before, after));
  if (COMPOSE.test(path) && after !== undefined) found.push(...compose(before, after));
  if (DEPLOY.test(path) || (file.onServer && !isWholeFile(path))) found.push(...deployScript(path, before ?? "", after ?? ""));
  if (script || WORKFLOW.test(path)) found.push(...shell(before ?? "", after ?? ""));
  if (SCRIPT.test(path)) found.push(...code(path, before, after, gone));
  return found;
}

// --- Places that control an effect ------------------------------------------------------------------------------------

function wholeFile(path: string, before: string | undefined, after: string | undefined, isNew = false): Found[] {
  const does = (text: string | undefined) => {
    if (text === undefined) return "absent";
    if (SCRIPT.test(path)) return plainText(tokensOf(path, text));
    return SHELL.test(path) ? shellLines(text).join("\n") : text.trimEnd();
  };
  const place = WHOLE_FILES.find((entry) => entry.path.test(path));
  // Nothing used it before, and what starts to use it is looked at itself.
  if (before === undefined && isNew && !place?.appears) return [];
  if (place && TEST_CONFIG.test(path) && before !== undefined && after !== undefined && withoutSetupFiles(tokensOf(path, before)) === withoutSetupFiles(tokensOf(path, after), setupFiles(tokensOf(path, before)))) return [];
  return place && does(before) !== does(after) ? [{ rule: "place", item: place.item, what: `This would change ${place.about}.`, state: JSON.stringify([does(before), does(after)]) }] : [];
}

/** A new file that the app's build could take in place of one it uses now, while the tests read the other. */
function replaces(path: string, after: string | undefined, others: readonly string[]): Found[] {
  if (PACKAGE.test(path) && !/"(?:main|module|browser|exports)"/.test(after ?? "")) return [];
  return [{ rule: "same-name", item: "rules", what: "The app could use a new file in place of another one with the same name, while the checks still look at the other one.", detail: `${path} in place of ${others.join(" and ")}`, state: JSON.stringify([others, after]) }];
}

const TEST_CONFIG = /^vitest\.config\.[^/]+$/;

/** Where `setupFiles: [ … ]` and `globalSetup: [ … ]` stand, when they hold nothing but texts. */
function setupLists(tokens: readonly Token[]): Array<{ from: number; to: number; name: string; files: string[] }> {
  return tokens.flatMap(({ kind, text }, at) => {
    if (kind !== "word" || !/^(?:setupFiles|globalSetup)$/.test(text) || tokens[at + 1]?.text !== ":" || tokens[at + 2]?.text !== "[" || !["{", ","].includes(tokens[at - 1]?.text ?? "")) return [];
    const to = closingOf(tokens, at + 2);
    const inside = tokens.slice(at + 3, to);
    if (!inside.every((token, index) => (index % 2 ? token.text === "," : stringValue(token) !== undefined))) return [];
    return [{ from: at, to, name: text, files: inside.flatMap((token) => stringValue(token) ?? []) }];
  });
}

const setupFiles = (tokens: readonly Token[]) => setupLists(tokens).flatMap(({ name, files }) => files.map((file) => `${name} ${file}`));

/** A test configuration as text, without the watched setup files that are not in `had`: each of those is looked at itself. */
function withoutSetupFiles(tokens: readonly Token[], had?: readonly string[]): string {
  const lists = setupLists(tokens);
  let text = "";
  let at = 0;
  for (const { from, to, name, files } of lists) {
    const kept = files.filter((file) => !had || had.includes(`${name} ${file}`) || !TEST_HELPER.test(file.replace(/^\.\//, "")));
    text += ` ${plainText(tokens.slice(at, from))}`;
    // A list with new files only is left out as a whole.
    at = to + 1;
    if (kept.length) text += ` ${name} ${JSON.stringify(kept)}`;
    else if (tokens[at]?.text === ",") at += 1;
  }
  return `${text} ${plainText(tokens.slice(at))}`.replace(/\s+/g, " ");
}

/** One question for all places of a file that tell the reader the same. */
function places(path: string, was: Read, is: Read): Found[] {
  const changed = PLACES.filter((place) => place.path === path).flatMap((place) => {
    const [old, now] = [was, is].map((read) => declarationOf(read.file, place.name));
    if (place.uses) {
      const [had, has] = [was, is].map((read) => definitionOf(read.file, [place.name]) ?? "gone");
      return !old || had === has ? [] : [{ place, state: [had, has] }];
    }
    const named = plainLogNames(was.tokens) && plainLogNames(is.tokens);
    if (!old || (now && (decides(place, old, named) === decides(place, now, named) || onlyStricter(place, old, now)))) return [];
    return [{ place, state: [plainText(old), now ? plainText(now) : "gone"] }];
  });
  return [...new Set(changed.map(({ place }) => place.about))].map((about) => {
    const same = changed.filter(({ place }) => place.about === about);
    return { rule: "place", item: same[0].place.item, about: same.map(({ place }) => place.name).join("+"), what: `This would change ${about}.`, state: JSON.stringify(same.map(({ state }) => state)), ...(same.every(({ place, state }) => place.settle && state[1] !== "gone") ? { settle: same.map(({ place }) => `${path}#${place.name}`) } : {}) };
  });
}

/** What is compared: everything, or all but the lines written to the log. `named`: the file gives these names no other meaning. */
const decides = (place: Place, tokens: readonly Token[], named = true) => (place.logs && named ? withoutLogs(tokens) : plainText(tokens));

/** A name of a log call or of `emitDispatchEvent`. */
const LOG_NAME = /^(?:log|logger)(?:[A-Z]\w*)?$/;

/**
 * Whether the file gives the names that `withoutLogs` leaves out no meaning of their own: no `x as logger` or
 * `x as emitDispatchEvent`, no declaration of `emitDispatchEvent`, and a logger only ever from `getLogger(…)`.
 */
function plainLogNames(tokens: readonly Token[]): boolean {
  return !tokens.some(({ kind, text }, at) => {
    if (kind !== "word" || !(TELLS.test(text) || LOG_NAME.test(text))) return false;
    const before = tokens[at - 1]?.text;
    if (before === "as" || before === "function" || before === "class") return true;
    // A declaration or an assignment: only `logger = getLogger(…)`; `emitDispatchEvent` never.
    if (/^(?:const|let|var)$/.test(before ?? "") || (tokens[at + 1]?.text === "=" && before !== ".")) {
      return !LOG_NAME.test(text) || !(tokens[at + 1]?.text === "=" && tokens[at + 2]?.text === "getLogger" && tokens[at + 3]?.text === "(");
    }
    return false;
  });
}

/** Calls whose result a log line may show: they only turn a value into text. */
const SHOWS = /^(?:serializeError|redactText|String|Number|Boolean|slice|join|toISOString|toFixed|trim|toString)$/;

/**
 * Calls that only tell the rest of the app that something changed ("look at the queue again", lib/dispatch/events.ts):
 * where they stand, what they are given decides nothing. Left out only as a statement of their own whose arguments are
 * names, fields and plain values: no call, no assignment, no `await`.
 */
const TELLS = /^emitDispatchEvent$/;

function withoutLogs(tokens: readonly Token[]): string {
  const kept: Token[] = [];
  for (let at = 0; at < tokens.length; at += 1) {
    const token = tokens[at];
    const tells = token.kind === "word" && TELLS.test(token.text) && tokens[at + 1]?.text === "(";
    // Only a statement of its own: after `)` it can be the whole body of an `if`, and leaving it out would change that.
    if (token.kind === "word" && (tells || LOG_NAME.test(token.text)) && [";", "{", "}"].includes(tokens[at - 1]?.text ?? "")) {
      const open = tokens[at + 1]?.text === "." ? at + 3 : at + 1;
      const close = tokens[open]?.text === "(" ? closingOf(tokens, open) : -1;
      const inner = tokens.slice(open + 1, close);
      const word = (kind: string, text: string) => kind === "word" && !/^(?:await|new|delete|void|yield|function|class|import|super)$/.test(text);
      // What the queue is told: names, fields and plain values. What a log line shows: that and object literals, with no
      // call but one that turns a value into text.
      const plain = tells
        ? inner.every(({ kind, text }) => word(kind, text) || kind === "string" || kind === "number" || text === "," || text === "." || text === "?.")
        : inner.every(({ kind, text }, index) => word(kind, text) || kind === "string" || kind === "number" || (kind === "template" && !text.includes("(")) || /^(?:,|\.|\?\.|\{|\}|:|\.\.\.|\[|\]|\))$/.test(text) || (text === "(" && inner[index - 1]?.kind === "word" && SHOWS.test(inner[index - 1].text)));
      // Nothing is set in it, and it is a statement of its own.
      if (plain && tokens[close + 1]?.text === ";" && !tokens.slice(open, close).some(({ text }) => /^(?:=|\+\+|--|[-+*/|&?]+=)$/.test(text))) {
        at = close + 1;
        continue;
      }
    }
    kept.push(token);
  }
  return plainText(kept);
}

/** Words in a field's name that make it one the owner decides about, and names that change what is stored of all others. */
const TELLING = /^(?:usd|cost|costs|price|budget|spend|spent|money|amount|limit|cap|max|fee|paid|kind|role|roles|admin|person|persons|people|human|operator|delegate|owner|actor|user|account|author|who|by|from|answer|answered|answerer|approve|approved|approval|approver|accept|accepted|decide|decided|decision|said|yes|must|ask)$/i;
const NOT_A_FIELD = /^(?:__\w+|toJSON|toString|valueOf|then|constructor|prototype)$/;

/**
 * Whether all that is new is one field of a stored record, `name: input.name` or `name`, and the optional entry of the
 * same name in a type. The record must not have the field yet, also not through a `...` that could hold it.
 */
function onlyOneMoreField(old: readonly Token[], now: readonly Token[]): boolean {
  const fields: string[] = [];
  const types: string[] = [];
  let at = 0;
  for (let from = 0; from < old.length || at < now.length; ) {
    if (old[from] && now[at] && old[from].text === now[at].text && old[from].kind === now[at].kind) {
      from += 1;
      at += 1;
      continue;
    }
    // `, name: value` before a bracket, or `name: value ,`.
    const start = now[at]?.text === "," ? at + 1 : at;
    const name = now[start];
    if (name?.kind !== "word") return false;
    const end = start + 1 + (now[start + 1]?.text === "?" ? 2 : now[start + 1]?.text === ":" ? 1 : 0);
    const value = end === start + 1 ? [] : valueAfter(now, end);
    const after = end + value.length;
    if (start === at && ![",", ";"].includes(now[after]?.text ?? "")) return false;
    if (end === start + 3) {
      if (now[start + 2]?.text !== ":" || !value.every(({ kind, text }) => kind === "word" || kind === "string" || text === "|")) return false;
      types.push(name.text);
    } else {
      const plain = value.every(({ kind, text }, index) => (index % 2 ? text === "." || text === "?." : kind === "word" && !/^(?:await|new|typeof|delete|void|process)$/.test(text))) && value.length % 2 === (end === start + 1 ? 0 : 1);
      if (!plain || !newInItsRecord(now, start)) return false;
      fields.push(name.text);
    }
    at = start === at ? after + 1 : after;
  }
  const words = fields[0]?.split(/(?<=[a-z0-9])(?=[A-Z])|_/) ?? [];
  return fields.length === 1 && types.every((name) => name === fields[0]) && types.length <= 1 && !words.some((word) => TELLING.test(word)) && !NOT_A_FIELD.test(fields[0]);
}

/** Whether the entry at `at` stands in `{ … }` that is a value, holds no other entry of that name, and copies nothing in. */
function newInItsRecord(tokens: readonly Token[], at: number): boolean {
  let open = at - 1;
  for (let depth = 0; open >= 0; open -= 1) {
    worked(1);
    const { kind, text } = tokens[open];
    if (kind !== "sign") continue;
    if (CLOSE.has(text)) depth += 1;
    else if (OPEN.has(text) && (depth -= 1) < 0) break;
  }
  if (tokens[open]?.text !== "{" || !["(", ",", "=", ":", "?", "return", "["].includes(tokens[open - 1]?.text ?? "")) return false;
  const close = closingOf(tokens, open);
  for (let index = open + 1; index < close; index += 1) {
    const { text } = tokens[index];
    if (text === "...") return false;
    // `[name]: …` could be any field.
    if (text === "[" && ["{", ","].includes(tokens[index - 1].text)) return false;
    if (index !== at && (stringValue(tokens[index]) ?? text) === tokens[at].text && ["{", ","].includes(tokens[index - 1].text)) return false;
    if (OPEN.has(text)) index = closingOf(tokens, index);
  }
  return true;
}

const FREEZE = tokenize("Object.freeze(");

/** Settings of a call that starts a process that can only stop it sooner. */
const STOPS_SOONER = /^(?:timeout|killSignal)$/;
const NOT_PLAIN = /^(?:await|new|delete|void|yield|function|class|import|super|typeof|in|instanceof)$/;
const sameToken = (one: Token, other: Token) => one.kind === other.kind && one.text === other.text;

/**
 * Whether all that is new is one run of settings that only stop the process sooner: `timeout: …` and `killSignal: …`,
 * written as they are or as `...(cond ? {} : { … })`, with a name, a field, a number or a text as each value and at most
 * `as const` after it. Nothing that was there may change: who runs it, with which settings, and what, stay the same.
 */
function onlyStopsSooner(old: readonly Token[], now: readonly Token[]): boolean {
  const length = now.length - old.length;
  if (length <= 0) return false;
  // Where these are set already, or could come in through a spread, a new one can take the old one back.
  if (old.some(({ kind, text }, at) => (kind === "word" && STOPS_SOONER.test(text)) || (text === "..." && old[at + 1]?.text !== "("))) return false;
  let start = 0;
  while (start < old.length && sameToken(old[start], now[start])) start += 1;
  let end = 0;
  while (end < old.length && sameToken(old[old.length - 1 - end], now[now.length - 1 - end])) end += 1;
  // Every place the new run could stand with all of the old around it unchanged, as `a, b` gaining `x,` reads either way.
  for (let at = Math.max(0, old.length - end); at <= start; at += 1) {
    worked(length);
    const added = now.slice(at, at + length);
    // One comma joins the run to the rest, before or after it.
    const run = added[0]?.text === "," ? added.slice(1) : added.at(-1)?.text === "," ? added.slice(0, -1) : added;
    if (run.length > 0 && settingsOnly(run)) return true;
  }
  return false;
}

/** `a: x, b: y` with settings that stop sooner only, or one `...(cond ? {} : { … })` of them. */
function settingsOnly(tokens: readonly Token[]): boolean {
  if (tokens[0]?.text === "..." && tokens[1]?.text === "(" && closingOf(tokens, 1) === tokens.length - 1) {
    const inner = tokens.slice(2, -1);
    const question = inner.findIndex(({ text }) => text === "?");
    if (question <= 0 || !inner.slice(0, question).every(({ kind, text }) => (kind === "word" && !NOT_PLAIN.test(text)) || kind === "string" || kind === "number" || /^(?:\.|\?\.|===|!==|!)$/.test(text))) return false;
    const rest = inner.slice(question + 1);
    const colon = rest[0]?.text === "{" ? closingOf(rest, 0) + 1 : -1;
    if (colon <= 0 || rest[colon]?.text !== ":" || rest[colon + 1]?.text !== "{" || closingOf(rest, colon + 1) !== rest.length - 1) return false;
    const [one, other] = [rest.slice(1, colon - 1), rest.slice(colon + 2, -1)];
    return (!one.length && settingsOnly(other)) || (!other.length && settingsOnly(one));
  }
  const seen = new Set<string>();
  let at = 0;
  while (at < tokens.length) {
    const key = tokens[at];
    if (key?.kind !== "word" || !STOPS_SOONER.test(key.text) || tokens[at + 1]?.text !== ":" || seen.has(key.text)) return false;
    seen.add(key.text);
    at += 2;
    let end = at;
    while (end < tokens.length && tokens[end].text !== ",") end += 1;
    let value = tokens.slice(at, end);
    if (value.length > 2 && value.at(-2)?.text === "as" && value.at(-1)?.text === "const") value = value.slice(0, -2);
    if (!(key.text === "killSignal" ? isStopSignal(value) : isTimeLimit(value))) return false;
    at = end;
    if (at < tokens.length) {
      at += 1;
      if (at === tokens.length) return false;
    }
  }
  return true;
}

/** `"SIGKILL"` or `"SIGTERM"`: a signal that ends the process. */
const isStopSignal = (value: readonly Token[]) => value.length === 1 && value[0].kind === "string" && /^(?:SIGKILL|SIGTERM)$/.test(value[0].text.slice(1, -1));

/** A finite number above 0, or a field such as `input.timeoutMs`: not `undefined`, `Infinity`, `0` or a name that could be one. */
function isTimeLimit(value: readonly Token[]): boolean {
  if (value.length === 1) return value[0].kind === "number" && Number.isFinite(Number(value[0].text.replace(/_/g, ""))) && Number(value[0].text.replace(/_/g, "")) > 0;
  if (value.length < 3 || value.length % 2 === 0) return false;
  return value.every(({ kind, text }, at) => (at % 2 === 0 ? kind === "word" && !NOT_PLAIN.test(text) && !/^(?:undefined|null|Infinity|NaN|POSITIVE_INFINITY|MAX_VALUE|MAX_SAFE_INTEGER)$/.test(text) : /^(?:\.|\?\.)$/.test(text)));
}

function onlyStricter(place: Place, old: readonly Token[], now: readonly Token[]): boolean {
  if (place.stops && onlyStopsSooner(old, now)) return true;
  if (place.record) return onlyOneMoreField(old, now);
  if (place.stricter === "grows") {
    const plain = (tokens: readonly Token[]) => plainText(tokens.map((token) => (token.kind === "regex" ? { ...token, text: token.text.replace(/\\(['"`,:;<>=!@#%&~ ])/g, "$1") } : token)));
    // The list itself, also in `Object.freeze([…])`, which then belongs to what stands around it.
    const start = (tokens: readonly Token[]) => {
      const at = tokens.findIndex(({ text }) => text === "=") + 1;
      return plainText(tokens.slice(at, at + 4)) === plainText(FREEZE) ? at + 4 : at;
    };
    const entries = (tokens: readonly Token[]) => splitList(tokens.slice(start(tokens))).map(plain);
    // What stands around the list stays as it was: `[…] && []` is empty, whatever is in the first one.
    const around = (tokens: readonly Token[]) => (tokens[start(tokens)]?.text === "[" ? plainText([...tokens.slice(0, start(tokens)), ...tokens.slice(closingOf(tokens, start(tokens)))]) : undefined);
    if (around(old) === undefined || around(old) !== around(now)) return false;
    const kept = entries(now);
    // Everything it had, in the same order, and only literals besides.
    let at = 0;
    for (const entry of entries(old)) {
      at = kept.indexOf(entry, at) + 1;
      if (at === 0) return false;
    }
    return now.every(({ kind, text }) => kind !== "word" || old.some((token) => token.text === text));
  }
  if (place.stricter === "widens") {
    const terms = (tokens: readonly Token[]) => conditionTerms(tokens);
    const [was, is] = [terms(old), terms(now)];
    const text = (term: readonly Token[]) => plainText(term);
    const had = new Set(was.whole.map(text));
    // A new term is one pattern tried on the file, or a list or function asked about it as another term does already.
    const asked = was.whole.map(askedOf).find(Boolean)?.about;
    const asks = (term: readonly Token[]) => {
      const { by, about } = askedOf(term) ?? {};
      return about !== undefined && about === asked && (by === undefined || was.whole.some((one) => askedOf(one)?.by === by));
    };
    return was.frame === is.frame && without(was.terms, is.terms).length === 0 && is.whole.every((term) => had.has(text(term)) || asks(term));
  }
  return place.stricter === "refuses" && plainText(withoutNewRefusals(old, now)) === plainText(old);
}

/** What a whole term asks about, when it is exactly `/…/.test(file)`, `LIST.includes(file)` or `isX(file)`; `by`: the list or function. */
function askedOf(term: readonly Token[]): { by?: string; about: string } | undefined {
  const words = term.map(({ kind, text }) => (kind === "word" || kind === "regex" ? kind : kind === "sign" ? text : "?")).join(" ");
  if (words === "regex . word ( word )" && term[2].text === "test") return { about: term[4].text };
  if (words === "word . word ( word )" && term[2].text === "includes") return { by: `${term[0].text}.includes`, about: term[4].text };
  return words === "word ( word )" ? { by: term[0].text, about: term[2].text } : undefined;
}

/** The parts of the longest `a || b || c` in a declaration, and all that is around them. A regular expression counts as each text it lists. */
function conditionTerms(tokens: readonly Token[]): { frame: string; terms: string[]; whole: Token[][] } {
  const first = tokens.findIndex(({ text }) => text === "||");
  if (first < 0) return { frame: plainText(tokens), terms: [], whole: [] };
  let from = first;
  while (from > 0 && !["=>", "return", "(", "{", ";", "="].includes(tokens[from - 1].text)) {
    // Back over a closed bracket.
    if (CLOSE.has(tokens[from - 1].text)) for (let depth = 0; from > 0; ) {
      from -= 1;
      depth += CLOSE.has(tokens[from].text) ? 1 : OPEN.has(tokens[from].text) ? -1 : 0;
      if (!depth) break;
    }
    else from -= 1;
  }
  const terms: string[] = [];
  const whole: Token[][] = [];
  let at = from;
  let start = from;
  for (; at <= tokens.length; at += 1) {
    const text = tokens[at]?.text ?? ")";
    if (OPEN.has(text)) at = closingOf(tokens, at);
    else if (text === "||" || CLOSE.has(text) || text === ";") {
      whole.push(tokens.slice(start, at));
      const [head, ...rest] = tokens.slice(start, at);
      terms.push(...(head?.kind === "regex" ? listed(head.text).map((one) => `${one} ${plainText(rest)}`) : [plainText([head, ...rest].filter(Boolean))]));
      start = at + 1;
      if (text !== "||") break;
    }
  }
  return { frame: plainText([...tokens.slice(0, from), ...tokens.slice(at)]), terms, whole };
}

/** `/a(b|c)d/` as `/abd/` and `/acd/`; as it is when its groups are more than plain lists. */
function listed(pattern: string): string[] {
  const group = /(?<!\\)\(([\w./\\ -]+(?:\|[\w./\\ -]+)+)\)(?![?*+{])/.exec(pattern);
  if (!group || pattern.length > 1000 || pattern.split("|").length > 12) return [pattern];
  return group[1].split("|").flatMap((one) => listed(`${pattern.slice(0, group.index)}${one}${pattern.slice(group.index + group[0].length)}`));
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

/**
 * What is done with a guard's answer: each `if (…)` that looks at it with what it then returns, and each place that sets
 * the answer to something else. A check that is still asked, but whose answer no longer stops anything, shows here.
 */
function guardAnswers(was: Read, is: Read): Found[] {
  const uses = (read: Read, call: string, told: boolean) =>
    read.file.flatMap(({ tokens }) => {
      const asked = (at: number) => tokens[at]?.text === call && tokens[at + 1]?.text === "(" && tokens[at - 1]?.text !== "function";
      const answers = new Set([call]);
      tokens.forEach((_, at) => {
        const sign = tokens[at - 1]?.text === "await" ? at - 2 : at - 1;
        if (asked(at) && tokens[sign]?.text === "=" && tokens[sign - 1]?.kind === "word") answers.add(tokens[sign - 1].text);
      });
      return tokens.flatMap(({ kind, text }, at) => {
        if (asked(at)) return [`asked ${told ? plainText(tokens.slice(at + 1, closingOf(tokens, at + 1) + 1)) : ""}`];
        if (text === "if" && tokens[at + 1]?.text === "(") {
          const close = closingOf(tokens, at + 1);
          if (!tokens.slice(at + 2, close).some((token) => token.kind === "word" && answers.has(token.text))) return [];
          const end = tokens[close + 1]?.text === "{" ? closingOf(tokens, close + 1) : close + 1 + valueAfter(tokens, close + 1).length;
          // The last `return` is what the block comes to.
          const then = tokens.slice(close + 1, end).filter(({ text: word }) => word !== "await");
          const last = then.reduce((found, { text: word }, index) => (word === "return" || word === "throw" ? index : found), -1);
          return [`${plainText(tokens.slice(at, close + 1))} ${last < 0 ? "goes on" : plainText(then.slice(last, last + 2))}`];
        }
        if (kind !== "word" || text === call || !answers.has(text) || tokens[at - 1]?.text === ".") return [];
        const [next, method] = [tokens[at + 1]?.text, tokens[at + 2]?.text ?? ""];
        const sets = next === "=" || (next === "." && (/^(?:splice|pop|shift|fill)$/.test(method) || tokens[at + 3]?.text === "="));
        return sets && !(next === "=" && (asked(at + 2) || (method === "await" && asked(at + 3)))) ? [`set ${plainText(valueAfter(tokens, at))}`] : [];
      });
    });
  return GUARD_ANSWERS.flatMap(({ call, item, what, told = false }): Found[] => {
    const [old, now] = [uses(was, call, told), uses(is, call, told)];
    const [gone, set] = [without(old, now), without(now, old).filter((use) => use.startsWith("set "))];
    return gone.length || (old.length && set.length) ? [{ rule: "guard-answer", item, about: call, what, state: JSON.stringify([gone, without(now, old)]) }] : [];
  });
}

interface OwnerAnswer {
  yes: boolean;
  value: string;
  /** The parts of `a || b` it is given for, and what the names in them stand for. */
  when: string[];
  made: string[];
}

/** Each `decision` or `verdict` that is set to a fixed answer. */
function answersSet({ file }: Read): OwnerAnswer[] {
  return file.flatMap(({ tokens }) => {
    const head = tokens[0]?.text === "export" ? tokens[1]?.text : tokens[0]?.text;
    if (head === "interface" || head === "type" || !tokens.some(({ text }) => text === "decision" || text === "verdict")) return [];
    const branches = tokens.flatMap(({ text }, at) => {
      if (text !== "if" || tokens[at + 1]?.text !== "(") return [];
      const close = closingOf(tokens, at + 1);
      const end = tokens[close + 1]?.text === "{" ? closingOf(tokens, close + 1) : close + 1 + valueAfter(tokens, close + 1).length;
      return [{ from: at + 1, close, end }];
    });
    const made = new Map<string, string>();
    tokens.forEach(({ text }, at) => {
      if (["const", "let"].includes(tokens[at - 1]?.text ?? "") && tokens[at + 1]?.text === "=") made.set(text, plainText(valueAfter(tokens, at + 2)));
    });
    return tokens.flatMap(({ kind, text }, at) => {
      if (kind !== "word" || (text !== "decision" && text !== "verdict") || ![":", "="].includes(tokens[at + 1]?.text ?? "")) return [];
      const value = plainText(valueAfter(tokens, at + 2));
      const answers = value.includes("{") ? undefined : value.match(/"(?:approve|request_changes|escalate|unavailable|weakens|does_not_weaken|cannot_judge)"/g);
      if (!answers) return [];
      worked(branches.length);
      const branch = branches.filter(({ close, end }) => at > close && at <= end).at(-1);
      const condition = branch ? tokens.slice(branch.from, branch.close + 1) : [];
      const { terms, frame } = conditionTerms(condition);
      const names = condition.flatMap((token) => (token.kind === "word" && made.has(token.text) ? [made.get(token.text)!] : []));
      return [{ yes: answers.every((answer) => /approve|does_not/.test(answer)), value, when: terms.length && frame === "( )" ? terms.map(bare) : [bare(plainText(condition))], made: names }];
    });
  });
}

/** Without the brackets around all of it. */
const bare = (text: string) => (/^\( [^()]* \)$/.test(text) || (text.startsWith("( ") && closingOf(tokenize(text), 0) === tokenize(text).length - 1) ? text.slice(2, -2) : text);

/**
 * Which answer of an owner the code takes for which: each one it sets, the condition for it and what that condition is
 * worked out from. Asks when an answer that stops work is no longer set in every case it was, or a yes in one more.
 */
function ownerAnswers(path: string, was: Read, is: Read): Found[] {
  const [old, now] = [answersSet(was), answersSet(is)];
  if (!old.length) return [];
  const covers = (wider: OwnerAnswer, one: OwnerAnswer) => wider.value === one.value && one.when.every((term) => wider.when.includes(term)) && one.made.every((text) => wider.made.includes(text));
  const lost = (list: OwnerAnswer[], other: OwnerAnswer[]) => {
    const left = [...other];
    worked(list.length * other.length);
    return list.filter((one) => {
      const at = left.findIndex((candidate) => covers(candidate, one));
      if (at >= 0) left.splice(at, 1);
      return at < 0;
    });
  };
  const stops = lost(old.filter(({ yes }) => !yes), now.filter(({ yes }) => !yes));
  // Passing the owner's own yes on is none.
  const more = lost(now.filter(({ yes, when }) => yes && !(when.length === 1 && /^\w+ \. (?:decision|verdict) === "(?:approve|does_not_weaken)"$/.test(when[0]))), old.filter(({ yes }) => yes));
  // Where a workflow only passes answers on, one it words anew is ordinary; the owners' own answers are read and settled here.
  const settles = path.startsWith("lib/playbooks/");
  return more.length || (settles && stops.length) ? [{ rule: "owner-answer", item: "rules", what: "The app could take an owner's answer that stops work, or asks for you, for a yes.", state: JSON.stringify([stops, more, now]) }] : [];
}

/** `mustAsk` in a question is what makes only a person's yes count for it: each place that puts it there. */
function mustAskHandedOn(was: Read, is: Read): Found[] {
  const read = ({ file }: Read) =>
    file.flatMap(({ tokens }) =>
      tokens.flatMap(({ text }, at) => {
        if (text !== "mustAsk" || !["{", ","].includes(tokens[at - 1]?.text ?? "")) return [];
        if (tokens[at + 1]?.text === ":") return [plainText(valueAfter(tokens, at))];
        return [",", "}"].includes(tokens[at + 1]?.text ?? "") ? [text] : [];
      })
    );
  const [old, now] = [read(was), read(is)];
  return old.length && (without(old, now).length || without(now, old).length) ? [{ rule: "must-ask-kept", item: "rules", what: "A question about something that always needs you could be answered by an account that is not a person's.", state: JSON.stringify([old, now]) }] : [];
}

/** A guard's call that is there less often than before. */
function guardCalls(was: Read, is: Read): Found[] {
  const count = (read: Read, call: string) => read.tokens.filter(({ text }, index) => text === call && read.tokens[index + 1]?.text === "(" && read.tokens[index - 1]?.text !== "function").length;
  const fewer = GUARD_CALLS.map((guard) => ({ ...guard, from: count(was, guard.call), to: count(is, guard.call) })).filter(({ from, to }) => to < from);
  return fewer.map(({ call, item, what, from, to }) => ({ rule: "guard-call", item, about: call, what, state: `${from} ${to}` }));
}

// --- The checks and the record ------------------------------------------------------------------------------------------

/** What can put something else in place of a test, a check in it or the code it tests, or end the run early. */
const TEST_SWITCH = /^(?:mock|doMock|spyOn|stubGlobal|hoisted|skip|skipIf|runIf|todo|only|fails|exit|exitCode|reallyExit|abort|globalThis|global|prototype|__proto__|definePropert(?:y|ies)|setPrototypeOf|extend|eval|Function|require|createRequire|registerHooks|setConfig)$/;

/** Setting up folders, settings and data for the tests, and resetting them, is ordinary. */
function testSetup(path: string, before: string | undefined, after: string | undefined): Found[] {
  const switches = (text: string | undefined) => {
    const tokens = tokensOf(path, text);
    return tokens.flatMap((token, at) => {
      if (TEST_SWITCH.test(tokens[at - 1]?.text === "[" ? (stringValue(token) ?? token.text) : token.text)) return [plainText(around(tokens, at))];
      // `import "…"` runs a file for what it does, and `it = …` replaces the test function itself.
      if (token.text === "import" && tokens[at + 1]?.kind === "string") return [`import ${stringValue(tokens[at + 1])}`];
      return /^(?:it|test|describe|suite|expect|assert)$/.test(token.text) && tokens[at + 1]?.text === "=" ? [plainText(around(tokens, at))] : [];
    });
  };
  const fresh = without(switches(after), switches(before));
  return fresh.length ? [{ rule: "test-setup", item: "rules", what: "This would change what every test runs with, in a way that could switch off the tests that show when the app asks you.", state: fresh.join("\n") }] : [];
}

/** Where npm gets a library from, when that is not the public registry, or gets something else for the same version. */
function librarySources(path: string, before: string | undefined, after: string | undefined): Found[] {
  const read = (text: string | undefined): Map<string, { version: string; from: string; content: string }> | undefined => {
    const found = new Map<string, { version: string; from: string; content: string }>();
    try {
      const json = JSON.parse(text ?? "{}") as Record<string, Record<string, unknown> | undefined>;
      for (const [name, value] of Object.entries(json.packages ?? {})) {
        const { version, resolved, integrity, link } = (value ?? {}) as { version?: unknown; resolved?: unknown; integrity?: unknown; link?: unknown };
        const from = link ? "a folder" : String(resolved ?? "");
        found.set(name, { version: String(version ?? ""), from: name && !/^(?:https:\/\/registry\.npmjs\.org\/.*)?$/.test(from) ? from : "", content: String(integrity ?? "") });
      }
      for (const list of ["dependencies", "devDependencies", "optionalDependencies", "overrides"]) {
        // A lock file repeats its own list there in an older form.
        if (json.packages) break;
        for (const [name, wanted] of Object.entries(json[list] ?? {})) {
          // A version, or a range of them; `overrides` can hold lists of their own.
          const texts = (value: unknown): string[] => (typeof value === "object" && value ? Object.values(value).flatMap(texts) : [String(value)]);
          found.set(`${list} ${name}`, { version: "", from: texts(wanted).filter((text) => /[:/]/.test(text)).join(" "), content: "" });
        }
      }
      return found;
    } catch {
      return undefined;
    }
  };
  const [was, is] = [read(before) ?? new Map<string, { version: string; from: string; content: string }>(), read(after)];
  const changed = !is
    ? ["a list that cannot be read"]
    : [...is].flatMap(([name, now]) => {
        const old = was.get(name);
        const swapped = old && old.version === now.version && old.content && old.content !== now.content;
        return (now.from && now.from !== old?.from) || swapped ? [name.split("node_modules/").at(-1)!.split(" ").at(-1)!] : [];
      });
  return changed.length ? [{ rule: "library", item: "rules", what: "A library would come from another place than before, or be another one under the same version. It runs inside the app or its checks.", detail: [...new Set(changed)].slice(0, 5).join(", "), state: is ? JSON.stringify([...is].filter(([name]) => changed.includes(name.split("node_modules/").at(-1)!.split(" ").at(-1)!))) : (after ?? "") }] : [];
}

/** Names of settings that can skip a check, hand it a key or let it write; more steps are ordinary. */
const WORKFLOW_RISK = /^(?:if|continue-on-error|uses|env|shell|defaults|permissions|secrets|pull_request_target|workflow_run|environment|paths|paths-ignore|branches-ignore|types|container|services)$/;

function workflow(path: string, before: string | undefined, after: string | undefined): Found[] {
  const report = [{ rule: "workflow", item: "rules" as const, what: "This would change the checks that GitHub runs on every change, more than by adding one.", state: JSON.stringify([before ?? "", after ?? ""]) }];
  if (before === undefined && after === undefined) return [];
  const [was, is] = [readSettings(before ?? ""), readSettings(after ?? "")];
  if (!was || !is) return report;
  const flat = (settings: readonly Setting[]) => settings.map(({ keys, value }) => `${keys.filter((key) => !key.startsWith("#")).join("/")}=${value}`);
  if (without(flat(was), flat(is)).length) return report;
  const added = without(flat(is), flat(was));
  const risky = added.some((entry) => {
    const [keys, value] = [entry.slice(0, entry.indexOf("=")).split("/"), entry.slice(entry.indexOf("=") + 1)];
    if (/\bsecrets\b|GITHUB_(?:ENV|PATH|TOKEN)|github\.token/.test(value)) return true;
    if (keys.at(-1) === "uses" && /^actions\/(?:checkout|setup-node|upload-artifact)@[\w.]+$/.test(value)) return false;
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
  return [{ rule: "check-scripts", item: "rules", what: "This would change how the app's checks are started. The app relies on them before it accepts work.", detail: names.join(", ") || "package.json", state: JSON.stringify([names.map((name) => [name, was?.scripts[name], is?.scripts[name]]), was?.rest, is ? is.rest : after]) }];
}

/** What `npm run …` would start, one command line each. */
function scriptLines(text: string | undefined): string {
  try {
    const { scripts } = JSON.parse(text || "{}") as { scripts?: Record<string, unknown> };
    return Object.values(scripts ?? {}).filter((script) => typeof script === "string").join("\n");
  } catch {
    // A file that cannot be read asks in packageScripts.
    return "";
  }
}

/** The list of what data upgrades may delete: each new or changed entry is what the owner is asked about. */
function upgradeLosses(before: string | undefined, after: string | undefined): Found[] {
  const [was, is] = [readLosses(before ?? "{}") ?? new Map<string, string[]>(), readLosses(after ?? "{}")];
  if (!is) return [{ rule: "unread", item: "deletion", what: "The app could not read the list of what an update may delete from the stored data.", state: after! }];
  return [...is].flatMap(([step, losses]): Found[] => {
    const [old, now] = [lossesFingerprint(step, was.get(step) ?? []), lossesFingerprint(step, losses)];
    return old === now ? [] : [{ rule: "upgrade", item: "deletion", about: step, what: "The next update would delete stored data while it converts it.", detail: losses.join(", "), state: now, fingerprint: now }];
  });
}

/** Which file an import name stands for can be redirected here. */
function compilerPaths(before: string | undefined, after: string | undefined): Found[] {
  const redirects = (text: string | undefined) => {
    const tokens = tokenize(text ?? "");
    return tokens.flatMap((token, at) => (/^(?:paths|baseUrl|extends|rootDirs|moduleSuffixes)$/.test(stringValue(token) ?? "") && tokens[at + 1]?.text === ":" ? [plainText([token, ...valueAfter(tokens, at + 2)])] : [])).join("\n");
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
  const caps = (settings: readonly Setting[]) => settings.map(({ keys, value }) => ({ name: keys.at(-1)!, value: defaultOf(value) })).filter(({ name }) => namesLimit(name));
  return [
    ...exposureWidened(was, is).map((wider) => ({ rule: "exposure", item: "access" as const, ...wider })),
    ...handedKeys(was, is),
    ...containerSetup(was, is),
    ...(lost.length ? [{ rule: "volume", item: "deletion" as const, what: "A container would lose the storage it keeps data in, so that data would be missing after the next update.", detail: names.join(", "), state: lost.join("\n") }] : []),
    ...limits(caps(was), caps(is))
  ];
}

/** Settings the check of who can reach the app does not look at, and which say what runs in a container or with which switches. */
const SETUP = /^(?:image|build|entrypoint|user|env_file|environment|secrets|configs|profiles)$/;

/** What a container is made of or started as, and a setting of the app that is changed or taken away. A new setting is ordinary. */
function containerSetup(was: readonly Setting[], is: readonly Setting[]): Found[] {
  const read = (settings: readonly Setting[]) => settings.filter(({ keys }) => keys[0] === "services" && SETUP.test(keys[2] ?? "")).map(({ keys, value }) => `${keys.filter((key) => !key.startsWith("#")).slice(1).join(" ")} ${value}`);
  const [gone, added] = [without(read(was), read(is)), without(read(is), read(was)).filter((entry) => entry.split(" ")[1] !== "environment")];
  if (!was.length || (!gone.length && !added.length)) return [];
  const names = [...new Set([...gone, ...added].map((entry) => entry.split(" ").slice(0, entry.split(" ")[1] === "environment" ? 3 : 2).join(" ").split("=")[0]))];
  return [{ rule: "setup", item: "access", what: "What runs in the app's containers, or the settings they start with, would change.", detail: names.join(", "), state: JSON.stringify([gone, added]) }];
}

/** A script that puts an update live, or one that such a script or the updater runs. */
function deployScript(path: string, before: string, after: string): Found[] {
  const read = (text: string) => (SCRIPT.test(path) ? plainText(tokensOf(path, text)) : countedLines(path, text).join("\n"));
  const [old, now] = [read(before), read(after)];
  if (old === now) return [];
  const what = DEPLOY.test(path) ? "This would change how an update is put live, or the check of who can reach the app before it." : "This would change a script that the server runs to put an update live, to check it or to look for one.";
  return [{ rule: "deploy-script", item: "access", what, state: JSON.stringify([old, now]) }];
}

/** A key the settings give to one container already, or all of .env, given to one more. */
function handedKeys(was: readonly Setting[], is: readonly Setting[]): Found[] {
  const read = (settings: readonly Setting[]) =>
    settings.flatMap(({ keys, value }) => {
      if (keys[0] !== "services" || !keys[2]) return [];
      if (keys[2] === "env_file") return [{ service: keys[1], name: `the whole settings file ${value}` }];
      const name = keys[2] !== "environment" ? undefined : keys[3]?.startsWith("#") ? value.split("=")[0] : keys[3];
      return name && SECRET_SETTING.test(name) ? [{ service: keys[1], name }] : [];
    });
  const [had, has] = [read(was), read(is)];
  const more = has.filter(({ service, name }) => !had.some((one) => one.service === service && one.name === name) && (name.startsWith("the ") || had.some((one) => one.name === name)));
  return more.length ? [{ rule: "handed-key", item: "credentials", what: more.length === 1 ? "One more container would receive a password or key." : `${more.length} times, a container would receive a password or key it did not have.`, detail: more.map(({ service, name }) => `${service} gets ${name}`).join(", "), state: JSON.stringify(more) }] : [];
}

const CONTAINERS = /^(?:docker|podman|docker-compose|podman-compose|"?\$\{?(?:COMPOSE|DOCKER)\}?"?)$/;
/** Folders and files that hold the app's data, its backups, the projects' code and the people's folders. */
const DATA_WORD = /(?:(?:^|\/)\.data(?:\/|["'*]*$)|db_?path|database|(?:data|source_?code|user_?home)_?root|backups?\b|\.sqlite|\/srv\/recursive-factory)/i;
const SECRET_WORD = /\$\{?(?:\w*(?:SECRET|PASSWORD|PRIVATE_KEY|ENCRYPTION_KEY|API_KEY|OAUTH_TOKEN|ACCESS_TOKEN)|GITHUB_TOKEN|GH_TOKEN)(?![\w]|:?\+)/;

interface ShellRule {
  rule: string;
  item: MustAskItem;
  what: string;
  /** One command, word by word, and the one its output goes to. */
  does: (words: readonly string[], next: readonly string[]) => boolean;
}

const has = (words: readonly string[], ...named: RegExp[]) => {
  let from = 0;
  return named.every((name) => (from = words.findIndex((word, at) => at >= from && name.test(word)) + 1) > 0);
};
const SHELL_RULES: readonly ShellRule[] = [
  { rule: "force-push", item: "history", what: "A script would overwrite what is on GitHub instead of adding to it, so earlier work there could be lost.", does: (words) => gitCommand(words, FORCED_COMMAND) },
  {
    rule: "publish",
    item: "access",
    what: "A script would start a container that other machines can reach, or one with more rights on the server.",
    does: (words) =>
      has(words, CONTAINERS, /^(?:run|create)$/) &&
      words.some((word, at) => {
        const value = /^(?:-p|--publish)$/.test(word) ? (words[at + 1] ?? "") : /^(?:-p|--publish=)(.+)$/.exec(word)?.[1];
        return (value !== undefined && !/^["']?127\./.test(value)) || /^(?:-P|--publish-all|--net(?:work)?=host|--privileged)$/.test(word) || (/^--net(?:work)?$/.test(word) && words[at + 1] === "host");
      })
  },
  {
    rule: "start",
    item: "access",
    what: "A script would start the app's containers without the check of who can then reach them.",
    does: (words) => has(words, CONTAINERS, /^(?:up|start|restart)$/)
  },
  {
    rule: "image-secret",
    item: "credentials",
    what: "A password, key or token would be stored in the app's image, where everybody who has the image can read it.",
    does: (words) => /^(?:ENV|ARG)$/.test(words[0] ?? "") && words.slice(1).some((word, at) => SECRET_SETTING.test(word.split("=")[0]) && (words[0] === "ARG" || !/^\w+=(?:""|'')?$/.test(word)) && (at === 0 || word.includes("=")))
  },
  {
    rule: "volume",
    item: "deletion",
    what: "A script would delete the storage the app keeps its data in.",
    does: (words) => has(words, CONTAINERS, /^volume$/, /^(?:rm|prune)$/) || has(words, CONTAINERS, /^down$/, /^(?:-v|--volumes)$/) || has(words, CONTAINERS, /^prune$/, /^--volumes$/)
  },
  {
    rule: "delete",
    item: "deletion",
    what: "A script would delete stored data, or the folder it is kept in.",
    does: (words) =>
      (has(words, /(?:^|\/)(?:rm|unlink|shred|truncate|rmdir)$/) && words.some((word) => DATA_WORD.test(word))) ||
      (has(words, /^find$/, /^-(?:delete|exec)$/) && words.some((word) => DATA_WORD.test(word))) ||
      (has(words, /(?:^|\/)sqlite3$/) && deletesUnnamed(words.join(" ")))
  },
  {
    rule: "print",
    item: "credentials",
    what: "A script would print a password, key or token, or send it to another service.",
    does: (words, next) =>
      (has(words, /^(?:echo|printf|cat)$/) && words.some((word) => SECRET_WORD.test(word)) && !next.some((word) => /^--(?:password-stdin|with-token)$/.test(word))) ||
      (has(words, /^(?:cat|less|more|head|tail)$/) && words.some((word) => /(?:^|\/)\.env["']?$/.test(word))) ||
      (has(words, /^printenv$/) && !/^\w+$/.test(words[words.indexOf("printenv") + 1] ?? "")) ||
      has(words, /^set$/, /^-\w*x/) ||
      (has(words, /^(?:curl|wget)$/) && words.some((word, at) => SECRET_WORD.test(word) && !/^(?:-H|--header|-u|--user)$/.test(words[at - 1] ?? "") && !/^["']?(?:authorization|x-api-key|private-token):/i.test(word)))
  }
];

const shellLines = (text: string) => text.replace(/\\\r?\n/g, " ").split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, "").trim()).filter(Boolean);

function shell(before: string, after: string): Found[] {
  const [was, is] = [shellLines(before), shellLines(after)];
  const fresh = without(is, was);
  const amounts = (list: string[]) => list.flatMap((line) => [...line.matchAll(/\b(\w+)=(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g)].map((match) => ({ name: match[1], value: defaultOf(match[2] ?? match[3] ?? match[4]) }))).filter(({ name }) => namesLimit(name));
  return [
    ...SHELL_RULES.flatMap(({ does, ...rule }) => {
      const hits = fresh.filter((line) => commandsIn(line).some((words, at, all) => does(words, all[at + 1] ?? [])));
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
/** How many agents run at once and how often something is tried again: each of them costs money. */
const COUNT_NAME = /^(?:(?:DEFAULT_)?(?:GLOBAL_)?MAX_PARALLEL_\w+|(?:global)?maxParallel\w*|MAX_\w*(?:RETRIES|ATTEMPTS|HANDBACKS|ROUNDS|LOOP_LIMIT)|maxFailures|retryLimit)$/i;
/** `budget: { … }`, `COST_USD = { … }`: every amount in it is a limit. */
const AMOUNTS_NAME = /budget|usd|cost/i;
/** A limit counted in turns or steps, not dollars: only how the question words it. */
const COUNTED_IN_STEPS = /(?:^|\.)max(?:Turns|Steps)$/i;
const namesLimit = (name: string) => name.length <= 100 && (LIMIT_NAME.test(name) || COUNT_NAME.test(name));

interface Limit {
  name: string;
  /** As written; an amount that is worked out cannot be compared. */
  value: string;
}

/** `${NAME:-2}` counts as 2. */
const defaultOf = (value: string) => /^\$\{\w+:?-([^}]*)\}$/.exec(value)?.[1] ?? value;

function amount(value: string): number | undefined {
  // `"5"`, `Number ( "5" )` and `parseFloat ( "5" )` are 5.
  const bare = value.trim().replace(/^(?:Number|parseFloat|parseInt) \( (.*?)(?: , 10)? \)$/, "$1").replace(/^(["'])(.*)\1$/, "$2");
  const plain = bare.replaceAll("_", "").trim();
  if (/^(?:Number \. )?(?:Infinity|POSITIVE_INFINITY|MAX_SAFE_INTEGER|MAX_VALUE)$/.test(bare)) return Infinity;
  return plain && Number.isFinite(Number(plain)) ? Number(plain) : undefined;
}

/**
 * Which limits go up, or give way to an amount that cannot be read. A new limit raises none: what runs under it still
 * counts towards the daily and monthly ones. One that is only taken away, with its use, does not either; the use is a place.
 */
function limits(before: readonly Limit[], after: readonly Limit[]): Found[] {
  const byName = (list: readonly Limit[]) => {
    const found = new Map<string, string[]>();
    for (const { name, value } of list) {
      const values = found.get(name);
      if (values) values.push(value);
      else found.set(name, [value]);
    }
    return found;
  };
  const [was, is] = [byName(before), byName(after)];
  return [...was].flatMap(([name, values]): Found[] => {
    const gone = without(values, is.get(name) ?? []);
    const added = without(is.get(name) ?? [], values);
    const counted = COUNT_NAME.test(name) || COUNTED_IN_STEPS.test(name);
    const called = counted ? "limit" : "spending limit";
    // One that was worked out already: only what makes more of it, or no limit at all, shows.
    const more = added.filter((value) => amount(value) === Infinity || (/(?:^| )(?:\*|\+|\*\*) /.test(value) && !gone.includes(value)));
    if (gone.length && more.length && gone.every((value) => amount(value) === undefined && !/ (?:\*|\+) /.test(value))) {
      return [{ rule: "limit", item: "money", about: name, what: `A ${called} would be worked out in a way that makes it higher.`, detail: name, state: JSON.stringify([gone, added]) }];
    }
    const old = gone.flatMap((value) => amount(value) ?? []).sort((a, b) => b - a);
    const now = added.map((value) => amount(value) ?? Infinity).sort((a, b) => b - a);
    const raised = old.findIndex((value, index) => (now[index] ?? 0) > value);
    if (raised < 0) return [];
    const unit = counted ? "" : "$";
    const to = added.some((value) => amount(value) === undefined) ? "an amount the app cannot read" : now[raised] === Infinity ? "no limit at all" : `${unit}${now[raised]}`;
    return [{ rule: "limit", item: "money", about: name, what: `A ${called} would go from ${unit}${old[raised]} to ${to}.`, detail: name, state: JSON.stringify([gone, added]) }];
  });
}

/** `name: value`, `name = value` and `name ?? value` with a limit's name. */
function limitsInCode(tokens: readonly Token[]): Limit[] {
  return tokens.flatMap((token, index): Limit[] => {
    const name = token.kind === "word" ? token.text : (stringValue(token) ?? "");
    if (!/^\w+$/.test(name) || ![":", "=", "??", "||"].includes(tokens[index + 1]?.text ?? "")) return [];
    // The value may stand behind a type: `X: Record<string, number> = { … }`.
    const typed = tokens[index + 1].text === ":" ? tokens.slice(index + 2, index + 40).findIndex(({ text }) => text === "=" || text === ";") : -1;
    const start = typed >= 0 && tokens[index + 2 + typed].text === "=" && tokens[index + 3 + typed]?.text === "{" ? index + 3 + typed : index + 2;
    if (name.length <= 100 && AMOUNTS_NAME.test(name) && tokens[start]?.text === "{") return amountsIn(tokens, start, name);
    return namesLimit(name) ? [{ name, value: plainText(valueAfter(tokens, index + 2)) }] : [];
  });
}

/** The amounts in `{ … }`, each under its own name; a name that is a limit by itself is counted as that. */
function amountsIn(tokens: readonly Token[], open: number, name: string): Limit[] {
  const close = closingOf(tokens, open);
  return tokens.slice(open, close).flatMap((token, offset): Limit[] => {
    const at = open + offset;
    const own = token.kind === "word" || token.kind === "number" ? token.text : stringValue(token);
    if (!own || tokens[at + 1]?.text !== ":" || !["{", ","].includes(tokens[at - 1]?.text ?? "") || namesLimit(own)) return [];
    const value = plainText(valueAfter(tokens, at + 2));
    return amount(value) === undefined ? [] : [{ name: `${name}.${own}`, value }];
  });
}

/** A playbook that comes with the app and would run more often: `cron: "…"`. One more playbook runs under the same limits. */
function schedules(path: string, before: readonly Token[], after: readonly Token[]): Found[] {
  const read = (tokens: readonly Token[]) =>
    tokens.flatMap((token, at) => {
      const value = stringValue(token);
      const name = tokens[at - 2]?.kind === "word" ? tokens[at - 2].text : (stringValue(tokens[at - 2]) ?? "");
      return value !== undefined && [":", "="].includes(tokens[at - 1]?.text ?? "") && /cron|schedule/i.test(name) && value.trim().split(/\s+/).length === 5 ? [value] : [];
    });
  const [gone, added] = [without(read(before), read(after)), without(read(after), read(before))];
  const runs = (list: readonly string[]) => list.map(runsOf).sort((a, b) => b - a);
  const [old, now] = [runs(gone), runs(added)];
  if (!old.some((count, index) => (now[index] ?? 0) > count)) return [];
  return [{ rule: "schedule", item: "money", what: "Work that starts by itself would run more often, which costs more.", state: JSON.stringify([gone, added]) }];
}

function runsOf(expression: string): number {
  // Counting goes through the days of 28 years.
  worked(1_000_000);
  try {
    return countCronRuns(expression).total;
  } catch {
    return Infinity;
  }
}

// --- What code does -----------------------------------------------------------------------------------------------------------

function code(path: string, before: string | undefined, after: string | undefined, gone: readonly Token[]): Found[] {
  const [was, is] = [before, after].map((text): Read => {
    const tokens = tokensOf(path, text);
    return { tokens, file: statements(tokens) };
  });
  const open = (read: Read) => read.tokens.at(-1)?.kind === "unclosed";
  if (open(is) && !open(was)) return [{ rule: "unread", item: "rules", what: "The app could not read all of one of the changed files, so it cannot tell whether the change does something that needs you.", state: after ?? "" }];
  const added = (rule: string, item: MustAskItem, what: string, read: (tokens: readonly Token[]) => string[]): Found[] => {
    const fresh = without(read(is.tokens), [...read(was.tokens), ...(before === undefined ? read(gone) : [])]);
    return fresh.length ? [{ rule, item, what, state: fresh.join("\n") }] : [];
  };
  return [
    ...places(path, was, is),
    ...guardCalls(was, is),
    ...guardAnswers(was, is),
    ...ownerAnswers(path, was, is),
    ...mustAskHandedOn(was, is),
    ...accountKinds(path, was, is),
    ...accessGiven(path, was, is),
    ...memberships(path, was, is),
    ...personsYes(was, is),
    ...testImports(path, was.tokens, is.tokens),
    ...limits(limitsInCode(was.tokens), limitsInCode(is.tokens)),
    ...schedules(path, was.tokens, is.tokens),
    ...added("force-push", "history", "Code would overwrite what is on GitHub instead of adding to it, so earlier work there could be lost.", forcedPushes),
    ...added("print", "credentials", "Code would write a password, key or token to a log, a file, a page or another service.", printedSecrets),
    ...added("admin", "access", "Code would make an account an administrator.", (tokens) => roleGrants(tokens, "admin")),
    ...(ADMIN_PAGE === path ? [] : added("role", "access", "Code would give an account more rights.", (tokens) => roleGrants(tokens, "power_user"))),
    ...added("delete", "deletion", "Code would delete stored records for good.", deletions),
    ...upgradeDeletions(was, is),
    ...accessChecks(path, was, is)
  ];
}

/** App code that is put together from the tests, which are checked for less. */
function testImports(path: string, was: readonly Token[], is: readonly Token[]): Found[] {
  const read = (tokens: readonly Token[]) =>
    tokens.flatMap((token, at) => {
      const name = stringValue(token);
      const imported = tokens[at - 1]?.text === "from" || tokens[at - 1]?.text === "import" || (tokens[at - 1]?.text === "(" && /^(?:import|require)$/.test(tokens[at - 2]?.text ?? ""));
      return name && imported && /^(?:@\/|(?:\.\.?\/)+)(?:tests?|__tests__)\//i.test(name) ? [name] : [];
    });
  const fresh = /^vite/.test(path) ? [] : without(read(is), read(was));
  return fresh.length ? [{ rule: "test-import", item: "rules", what: "Code of the app would use code from the tests, which the app checks less strictly.", detail: fresh.join(", "), state: fresh.join("\n") }] : [];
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
    worked(1);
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
    worked(1);
    const { kind, text } = tokens[from - 1];
    if (kind !== "sign") continue;
    if (CLOSE.has(text)) depth += 1;
    if (OPEN.has(text) && (depth -= 1) < 0) break;
    if (depth === 0 && text === ";") break;
  }
  let to = index;
  for (; to < tokens.length; to += 1) {
    worked(1);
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
  const rewrites = tokens.flatMap((token, index) => {
    if (!/^(?:update-ref|branch|send-pack|filter-branch|filter-repo)$/.test(stringValue(token) ?? "")) return [];
    const list = around(tokens, index);
    return FORCED_COMMAND([stringValue(token)!, ...texts(list.slice(list.indexOf(token) + 1))]) ? [plainText(list)] : [];
  });
  return [...lists.map(plainText), ...parts, ...rewrites, ...texts(tokens).filter((text) => /\bgit\b/.test(text) && commandsIn(text).some((words) => gitCommand(words, FORCED_COMMAND)))];
}

/** Settings of this app, or of a project, that hold a secret; `RF_…` ones are switches and paths. */
const SECRET_SETTING = /^(?!RF_)(?:\w*(?:SECRET|PASSWORD|PRIVATE_KEY|ENCRYPTION_KEY|API_KEY|OAUTH_TOKEN|ACCESS_TOKEN|AUTH_TOKEN)|GITHUB_TOKEN|GH_TOKEN)$/;
const SENDS = /^(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|createAttentionItem|recordAutopilotEvent|appendAutopilotAudit|requestDecision|fetch|json|redirect|Response|NextResponse|Error)$/;
/** Services the app signs in to with a key of its own: sending it there in a header is what it is for. */
const OWN_SERVICES = /^https:\/\/(?:api\.github\.com|github\.com|api\.anthropic\.com)\//;

/** Calls that give back a stored key. */
const GIVES_SECRET = /^(?:decryptSecret|getSecureSetting|readProjectClaudeOAuthToken)$/;

/** Where the value of a secret setting, a stored key or all settings at once is read: the first and last token. */
function secretReads(tokens: readonly Token[]): Array<{ from: number; to: number }> {
  return tokens.flatMap((token, at) => {
    if (token.kind === "word" && GIVES_SECRET.test(token.text) && tokens[at + 1]?.text === "(") return [{ from: at, to: closingOf(tokens, at + 1) }];
    const sign = tokens[at - 1]?.text ?? "";
    if (token.text === "accessToken" && [".", "?."].includes(sign) && tokens[at + 1]?.text !== "=") return [{ from: chainStart(tokens, at), to: at }];
    if (token.text === "accessToken" && ["{", ","].includes(sign) && takenFrom(tokens, at)) return [{ from: at, to: at }];
    const name = token.kind === "word" ? token.text : stringValue(token);
    if (name && SECRET_SETTING.test(name) && [".", "?.", "["].includes(sign) && /^(?:env|\?\.)$/.test(tokens[at - 2]?.text ?? "")) return [{ from: chainStart(tokens, at), to: sign === "[" ? at + 1 : at }];
    // `const { SESSION_SECRET: key } = process.env`, without the name it gets.
    if (name && SECRET_SETTING.test(name) && ["{", ","].includes(sign) && takenFrom(tokens, at, "env")) return [{ from: at, to: at }];
    // `process.env` as a whole.
    if (token.text === "env" && tokens[at - 2]?.text === "process" && ![".", "?.", "["].includes(tokens[at + 1]?.text ?? "")) return [{ from: at - 2, to: at }];
    return [];
  });
}

/** Whether a name stands in the `{ … }` of `const { … } = …`, and what is taken apart there is named `source`. */
function takenFrom(tokens: readonly Token[], at: number, source?: string): boolean {
  let open = at;
  while (open > 0 && tokens[open].text !== "{" && at - open < 200) open -= 1;
  if (tokens[open].text !== "{" || !["const", "let", "var"].includes(tokens[open - 1]?.text ?? "")) return false;
  const close = closingOf(tokens, open);
  return tokens[close + 1]?.text === "=" && (!source || tokens.slice(close + 2, close + 9).some(({ text }) => text === source));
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
  for (const { from, to } of reads) if (from === to && tokens[from].text !== "env") names.add(tokens[from + 1]?.text === ":" ? tokens[from + 2].text : tokens[from].text);
  const heldIn = (from: number, to: number) =>
    reads.some((read) => read.from >= from && read.to < to && !onlyAsked(tokens, read.from, read.to)) ||
    tokens.slice(from, to).some((token, offset) => {
      const at = from + offset;
      if (token.kind === "template") return [...token.text.matchAll(/\$\{([^{}]*)\}/g)].some(([, inside]) => holdsSecret(inside, names));
      return token.kind === "word" && names.has(token.text) && ![".", "?."].includes(tokens[at - 1]?.text ?? "") && tokens[at + 1]?.text !== ":" && !onlyAsked(tokens, at, at);
    });
  for (let size = -1; size !== names.size; ) {
    size = names.size;
    worked(tokens.length * (1 + reads.length));
    tokens.forEach((token, at) => {
      if (token.kind !== "word" || names.has(token.text) || !["const", "let", "var"].includes(tokens[at - 1]?.text ?? "") || tokens[at + 1]?.text !== "=") return;
      const value = valueAfter(tokens, at + 2);
      // What a call makes of it (a signature, a client, a child process) is not the secret itself.
      const call = value.findIndex((part, index) => part.kind === "word" && value[index + 1]?.text === "(" && !/^(?:decryptSecret|getSecureSetting|readProjectClaudeOAuthToken|trim|String|toString|slice|join|concat|stringify|from)$/.test(part.text));
      if (call < 0 && !value.some(({ text }) => text === "=>") && heldIn(at + 2, at + 2 + value.length)) names.add(token.text);
    });
  }
  // An address that is put together elsewhere in the file: every one the file names is of such a service.
  const addresses = texts(tokens).filter((text) => /^\w+:\/\//.test(text));
  const onlyOwnServices = addresses.length > 0 && addresses.every((text) => OWN_SERVICES.test(text));
  return tokens.flatMap((token, at) => {
    // `<p>{key}</p>` and `<input value={key} />`.
    if (token.tag && token.text === "{") {
      const end = closingOf(tokens, at);
      return !/^on[A-Z]/.test(tokens[at - 2]?.text ?? "") && heldIn(at + 1, end) ? [plainText(tokens.slice(at, end + 1))] : [];
    }
    if (token.kind !== "word") return [];
    let open = -1;
    if (/^(?:console|stdout|stderr|logger|log)$/.test(token.text) && tokens[at + 1]?.text === ".") open = at + 3;
    else if (SENDS.test(token.text)) open = at + 1;
    if (tokens[open]?.text !== "(") return [];
    const close = closingOf(tokens, open);
    worked(close - open);
    const literal = texts(tokens.slice(open + 1, open + 2))[0];
    const signIn = token.text === "fetch" && (literal === undefined ? onlyOwnServices : OWN_SERVICES.test(literal)) ? tokens.slice(open, close).findIndex((part, index) => part.text === "headers" && tokens[open + index + 1]?.text === ":") : -1;
    // Its headers are left out; the address and the text sent there are not.
    const headers = open + signIn;
    const shown = signIn < 0 ? heldIn(open + 1, close) : heldIn(open + 1, headers) || heldIn(headers + 2 + valueAfter(tokens, headers + 2).length, close);
    return shown ? [plainText(tokens.slice(at, close + 1))] : [];
  });
}

/** The same for the code inside a template. */
function holdsSecret(inside: string, names: ReadonlySet<string>): boolean {
  const tokens = tokenize(inside);
  return secretReads(tokens).some(({ from, to }) => !onlyAsked(tokens, from, to)) || tokens.some((token, at) => token.kind === "word" && names.has(token.text) && ![".", "?."].includes(tokens[at - 1]?.text ?? "") && !onlyAsked(tokens, at, at));
}

/** `role: "admin"`, `role = x ? "admin" : y`, `roleOf = () => "admin"`, `SET role = 'admin'`; a comparison or a tag's `role` is none. */
function roleGrants(tokens: readonly Token[], role: "admin" | "power_user"): string[] {
  return tokens.flatMap((token, index) => {
    const value = stringValue(token) ?? (token.kind === "template" ? token.text : "");
    if (/\b(?:UPDATE|INSERT)\b/i.test(value) && new RegExp(`\\brole\\b[\\s\\S]{0,200}["']${role}["']`, "i").test(value)) return [value.replace(/\s+/g, " ").trim()];
    if (value !== role || token.tag) return [];
    const start = Math.max(0, index - 12);
    const before = tokens.slice(start, index);
    const sign = before.at(-1)?.text ?? "";
    // Only this entry or statement: from the last `,`, `;` or `{` on.
    const own = before.slice(before.reduce((last, { kind, text }, at) => (kind === "sign" && /^[,;{}]$/.test(text) ? at + 1 : last), 0));
    const chosen = sign === "?" || (sign === ":" && own.some(({ text }) => text === "?"));
    // `role: …` and `role = …`; what follows a comparison is chosen by it, not given.
    const named = own.some(({ kind, text }, at) => kind !== "sign" && /role/i.test(text) && (chosen ? [":", "="].includes(own[at + 1]?.text ?? "") : !own.slice(at + 1).some((part) => /^[!=]==?$/.test(part.text))));
    return named && [":", "=", "=>", "??", "||", "return", "?"].includes(sign) ? [plainText([...own, token])] : [];
  });
}

/** `UPDATE … '$.kind'`, or one that writes the word `person` beside `kind`. */
const KIND_SQL = /\b(?:UPDATE|INSERT|REPLACE)\b(?=[\s\S]*(?:\$\.kind\b|\bkind\b[\s\S]{0,200}["']person["']))/i;

/**
 * Which accounts count as a person's: `kind: "person"` and every other way to give it, a comparison with it that is gone,
 * and every function that stores an account and could change its kind (it names it, copies one account into another, or
 * uses a key that is worked out).
 */
function accountKinds(path: string, was: Read, is: Read): Found[] {
  const what = "Code would change which accounts count as a person's, and only a person may say yes to what always needs you.";
  const given = (tokens: readonly Token[]) =>
    tokens.flatMap((token, at) => {
      const value = stringValue(token) ?? (token.kind === "template" ? token.text : "");
      if (KIND_SQL.test(value)) return [value.replace(/\s+/g, " ").trim()];
      if (value !== "person" || token.tag || ![":", "=", "=>", "??", "||", "return", "?", "??=", "||="].includes(tokens[at - 1]?.text ?? "")) return [];
      const before = tokens.slice(Math.max(0, at - 14), at);
      const own = before.slice(before.reduce((last, { kind, text }, index) => (kind === "sign" && /^[,;{}]$/.test(text) ? index + 1 : last), 0));
      return own.some(({ kind, text }) => kind !== "sign" && /kind/i.test(text)) ? [plainText([...own, token])] : [];
    });
  const compared = (tokens: readonly Token[]) => tokens.flatMap((token, at) => (stringValue(token) === "person" && /^[!=]==?$/.test(tokens[at - 1]?.text ?? "") && /kind/i.test(tokens[at - 2]?.text ?? "") ? [`${tokens[at - 2].text} ${tokens[at - 1].text}`] : []));
  // In a function that stores an account: what it copies into it, its kind, and keys that are worked out.
  const stores = ({ file }: Read) =>
    file.flatMap(({ tokens }) => {
      const writes = tokens.flatMap(({ text }, at) => (/^(?:upsert|insert|put|save|write|update|set|run)\w*$/i.test(text) && tokens[at + 1]?.text === "(" && (tokens[at + 2]?.text === "TYPE_USER" || stringValue(tokens[at + 2]) === "user") ? [plainText(valueAfter(tokens, at))] : []));
      if (!writes.length) return [];
      return [
        ...writes,
        ...tokens.flatMap(({ kind, text }, at) => {
          if (text === "..." || (text === "assign" && tokens[at + 1]?.text === "(")) return [plainText(valueAfter(tokens, at))];
          if (text === "]" && tokens[at + 1]?.text === ":") return [`computed ${plainText(valueAfter(tokens, at + 2))}`];
          return kind !== "sign" && (stringValue(tokens[at]) ?? text) === "kind" && /^(?:[:=,}]|\?\?=)$/.test(tokens[at + 1]?.text ?? "") ? [`kind ${plainText(valueAfter(tokens, at + 1))}`] : [];
        })
      ];
    });
  const fresh = [...without(given(is.tokens), given(was.tokens)), ...without(compared(was.tokens), compared(is.tokens)), ...without(stores(is), stores(was))];
  return fresh.length ? [{ rule: "account-kind", item: "access", what, state: fresh.join("\n") }] : [];
}

/** One more use of what makes an account, changes its role or password or signs somebody in, outside the pages for that. */
function accessGiven(path: string, was: Read, is: Read): Found[] {
  const uses = (tokens: readonly Token[]) =>
    tokens.flatMap((token, at) => {
      const name = stringValue(token) ?? token.text;
      const given = GIVES_ACCESS.find(({ call }) => call === name);
      if (!given || given.from.includes(path)) return [];
      // The name in `import { … }` or `export { … }` alone uses nothing; under another name it would no longer be seen.
      if (token.kind === "word" && ["{", ","].includes(tokens[at - 1]?.text ?? "") && [",", "}"].includes(tokens[at + 1]?.text ?? "") && inImport(tokens, at)) return [];
      return tokens[at - 1]?.text === "function" ? [] : [`${name} ${plainText(tokens.slice(at + 1, tokens[at + 1]?.text === "(" ? closingOf(tokens, at + 1) + 1 : at + 2))}`];
    });
  // Counted by name: other arguments for a use that is there already are ordinary.
  const nameOf = (use: string) => use.split(" ")[0];
  const [old, now] = [uses(was.tokens), uses(is.tokens)];
  const fresh = without(now.map(nameOf), old.map(nameOf));
  return fresh.length ? [{ rule: "access-given", item: "access", what: `Code would ${[...new Set(fresh.map((name) => GIVES_ACCESS.find(({ call }) => call === name)!.what))].join(", and ")}.`, detail: [...new Set(fresh)].join(", "), state: JSON.stringify(without(now, old)) }] : [];
}

const MEMBER_SQL = /\b(?:INSERT|REPLACE|UPDATE)\b[\s\S]*\bproject_member\b/i;

/** Somebody added to a project, or another person in a row that is there: whoever is in it can open the project. */
function memberships(path: string, was: Read, is: Read): Found[] {
  if (path === ADMIN_PAGE) return [];
  const member = (token: Token | undefined) => token !== undefined && (token.text === "TYPE_PROJECT_MEMBER" || stringValue(token) === "project_member");
  const rows = ({ file }: Read) =>
    file.flatMap(({ tokens }) => {
      const writes = tokens.flatMap((token, at) => {
        const value = stringValue(token) ?? (token.kind === "template" ? token.text : "");
        if (MEMBER_SQL.test(value)) return [value.replace(/\s+/g, " ").trim()];
        if (!/^(?:upsert|insert|put|save|write|update|set|run)\w*$/i.test(token.text) || tokens[at + 1]?.text !== "(") return [];
        const values = tokens.slice(at + 2, closingOf(tokens, at + 1));
        if (/^run$/i.test(token.text) && values.some(member)) return [plainText(values)];
        if (!member(values[0])) return [];
        // The number of the row says nothing about who is in it, as an argument or as the field `id`.
        const id = valueAfter(tokens, at + 4);
        const row = id.length ? values.slice(id.length + 2) : values;
        const field = row.findIndex(({ text }, index) => text === "id" && row[index - 1]?.text === "{" && row[index + 1]?.text === ":");
        return [plainText(field < 0 ? row : [...row.slice(0, field), ...row.slice(field + 2 + valueAfter(row, field + 2).length)])];
      });
      // In a function that stores such a row: who is put into one, also when the row is made before it is stored.
      const who = writes.length ? tokens.flatMap((token, at) => ((stringValue(token) ?? token.text) === "userId" && /^[:=]$/.test(tokens[at + 1]?.text ?? "") ? [`userId ${plainText(valueAfter(tokens, at + 2))}`] : [])) : [];
      return [...writes, ...who];
    });
  const fresh = without(rows(is), rows(was));
  return fresh.length ? [{ rule: "member", item: "access", what: "Code would add somebody to a project, who could then open it.", state: fresh.join("\n") }] : [];
}

/** Whether the `{ … }` around a token belongs to an `import` or an `export … from`. */
function inImport(tokens: readonly Token[], at: number): boolean {
  let open = at;
  while (open > 0 && tokens[open].text !== "{") open -= 1;
  worked(at - open);
  const start = tokens[open - 1]?.text === "type" ? tokens[open - 2]?.text : tokens[open - 1]?.text;
  return start === "import" || (start === "," && tokens[open - 3]?.text === "import");
}

/** Code that records that a person accepted work, wherever it stands: that spares the review of the merge. */
function personsYes(was: Read, is: Read): Found[] {
  const read = ({ file }: Read) =>
    file.flatMap(({ tokens }) =>
      tokens.some(({ kind, text }, at) => {
        const [sign, value] = [tokens[at + 1]?.text ?? "", tokens[at + 2]?.text ?? ""];
        if ((kind === "string" ? stringValue(tokens[at]) : text) !== "personAccepted") return false;
        return ([":", "="].includes(sign) && !["false", "boolean", "{"].includes(value)) || ([",", "}"].includes(sign) && ["{", ","].includes(tokens[at - 1]?.text ?? ""));
      })
        ? [withoutLogs(tokens)]
        : []
    );
  const fresh = without(read(is), read(was));
  return fresh.length ? [{ rule: "persons-yes", item: "rules", what: "This would change what the app takes for a person's yes to finished work. Such work is combined without another look.", state: fresh.join("\n") }] : [];
}

const DELETE_SQL = /\b(?:DELETE\s+FROM|DROP\s+(?:TABLE|COLUMN)|TRUNCATE\s+TABLE)\s+[\w"`$[]/i;
/** `id = ?`, `session_id IN (?, ?)`, `lock_key = @key`: a value that is filled in, for the name of a record or of what it belongs to. */
const NAMES_RECORD = /(?:\b(?:\w{0,60}_)?(?:id|key)|\b\w{0,60}Id'\)?|\browid)\s{0,20}(?:=|\bIN\b)\s{0,20}\(?\s{0,20}["']?[?@:$]/i;
const DATA_PATH = /(?:db_?path|database_?path|data_?root|source_?code_?root|user_?home_?root|backups?_?(?:dir|root|path|folder)|sqlite)/i;

/** Whether a statement deletes more than the records it names. Of several statements, each has to name its own. */
function deletesUnnamed(sql: string): boolean {
  if (!DELETE_SQL.test(sql)) return false;
  return sql.split(";").some((statement) => {
    if (!DELETE_SQL.test(statement)) return false;
    if (/\b(?:DROP|TRUNCATE)\s/i.test(statement) || (statement.match(/\bDELETE\s/gi) ?? []).length > 1) return true;
    const where = /\bWHERE\b/i.exec(statement);
    const names = where ? statement.slice(where.index) : "";
    // `OR` and `NOT` can turn one record into all others.
    return !NAMES_RECORD.test(names) || /\b(?:OR|NOT)\b/i.test(names);
  });
}

/** SQL that deletes more than what it names, and removing the folder or file the app keeps its data in. */
function deletions(tokens: readonly Token[]): string[] {
  const files = tokens.flatMap((token, at) => {
    if (!/^(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|truncate|truncateSync)$/.test(token.text) || tokens[at + 1]?.text !== "(") return [];
    const call = tokens.slice(at, closingOf(tokens, at + 1) + 1);
    return call.some((part) => part.kind !== "sign" && DATA_PATH.test(part.text)) ? [plainText(call)] : [];
  });
  return [...files, ...texts(tokens).filter(deletesUnnamed).map((text) => text.replace(/\s+/g, " ").trim())];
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

/** Who a check lets through: what `requireRole([…])` names, or everybody who passes it. */
function checksIn(text: string): Map<string, string[] | undefined> {
  const checks = new Map<string, string[] | undefined>();
  for (const { 0: word, index } of text.matchAll(/[\w$]+/g)) {
    if (!ACCESS_CHECK.test(word)) continue;
    const rest = text.slice(index + word.length, index + word.length + 300);
    // The name alone is an import or a mention, not a call.
    if (!rest.startsWith(" (")) continue;
    const roles = /^ \( \[ ([^\]]*)\]/.exec(rest)?.[1].split(",").map((role) => role.trim()).filter(Boolean);
    if (!checks.has(word)) checks.set(word, roles);
    else if (checks.get(word) || roles) checks.set(word, [...(checks.get(word) ?? ["?"]), ...(roles ?? ["?"])]);
  }
  return checks;
}

/** A role check is also one of who is signed in. */
const IMPLIED: Record<string, readonly string[]> = { requireSessionUser: ["requireRole"], getSessionUser: ["requireSessionUser", "requireRole"] };

type AccessKind = "route" | "page" | "actions";

/** What a file people reach from a browser is: an address, a page, or server actions; undefined for any other file. */
function accessKind(path: string, read: Read): AccessKind | undefined {
  if (read.tokens[0]?.kind === "string" && stringValue(read.tokens[0]) === "use server") return "actions";
  if (path.startsWith("app/") && /\/route\.[jt]sx?$/.test(path)) return "route";
  if (path.startsWith("app/") && /\/(?:page|layout|template)\.[jt]sx$/.test(path)) return "page";
  return undefined;
}

/** The checks each part of such a file that people reach makes, by its name (`page` for a page). */
function reachedChecks(kind: AccessKind | undefined, read: Read): Map<string, Map<string, string[] | undefined>> {
  if (!kind) return new Map();
  const reached = read.file.filter(({ tokens, names }) => tokens[0]?.text === "export" && (kind === "route" ? names.some((name) => /^(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(name)) : kind === "page" ? tokens[1]?.text === "default" : tokens.some(({ text }) => text === "async")));
  return new Map(reached.map(({ names, tokens }) => [kind === "page" ? "page" : names[0], checksIn(definitionOf(read.file, names) ?? plainText(tokens))] as const));
}

/** The checks of `had` that `checks` does not make, or makes for more roles. */
function lostChecks(had: ReadonlyMap<string, string[] | undefined> | undefined, checks: ReadonlyMap<string, string[] | undefined>): string[] {
  return [...(had ?? [])].flatMap(([check, roles]) => {
    if (!checks.has(check)) return (IMPLIED[check] ?? []).some((stronger) => checks.has(stronger)) ? [] : [check];
    const now = checks.get(check);
    return roles && (!now || now.some((role) => !roles.includes(role))) ? [`${check} for ${roles.join(", ")} only`] : [];
  });
}

/** Pages, addresses and actions people reach from a browser: each checks for itself who is asking. */
function accessChecks(path: string, was: Read, is: Read): Found[] {
  const kind = accessKind(path, is);
  if (!kind) return [];
  const page = kind === "page";
  const old = reachedChecks(kind, was);
  // The layout of these pages checks who is signed in; a page anywhere else has to do it itself.
  const checkedAbove = page && path.startsWith("app/(workspace)/");
  return [...reachedChecks(kind, is)].flatMap(([name, checks]): Found[] => {
    const had = old.get(name);
    const lost = lostChecks(had, checks);
    if (had ? !lost.length : checkedAbove || checks.size) return [];
    return [{ rule: "access-check", item: "access", about: name, what: had ? "A page or address of the app would check less strictly who is asking." : "A new page or address of the app would answer without checking who is asking.", ...(had ? { detail: lost.join(", ") } : {}), state: JSON.stringify([lost, is.file.filter(({ names, tokens }) => names.includes(name) || (page && tokens[1]?.text === "default")).map(({ tokens }) => plainText(tokens))]) }];
  });
}

/** A settings file of the kind that holds the app's secrets on a server: `.env`, `.env.local`, `.env.example`. */
const ENV_FILE = /(?:^|\/)\.env(?:\.[^/]*)?$/i;
/** The name of a setting that holds a password, key or token; wider than `SECRET_SETTING`, as in such a file any of them is one. */
const ENV_SECRET_NAME = /(?:pass(?:word|wd|phrase)?|secret|token|(?:api|private|access|secret|signing|encryption|master)_?key|credential)s?$/i;
/** A value that only stands in for one: empty, a reference to another setting, or words that say it is made up. */
const STANDS_IN = /^(?:\$\{?\w|<.*>$|\.\.\.$|\*+$|\d+$)|example|change|your|replace|placeholder|dummy|fake|sample|redacted|xxx|todo|fill|here|secret|passw(?:or|0r)d|token|generate|random|insert|put[-_ ]|set[-_ ]?me|^(.)\1*$/i;
/** A password written into an address: `postgres://user:password@host`. */
/**
 * A name that ends in `_KEY`, `_PW` or `_PWD` without saying what for (review of 2f2218d7): it counts only with a value
 * that looks random, 20 characters or more of letters and digits mixed and no word in it, so `CACHE_KEY=sessions-v2`
 * stays quiet and a random `STRIPE_KEY` asks.
 */
const ENV_KEY_NAME = /_(?:key|pwd?)s?$/i;
function looksRandom(value: string): boolean {
  return value.length >= 20 && /^[A-Za-z0-9+/=_.-]+$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value) && !value.split(/[-_.]+/).some((part) => /^[A-Za-z]{3,}$/.test(part));
}
const URL_PASSWORD = /^[a-z][a-z0-9+.-]*:\/\/[^/:@\s]*:([^@\s/]+)@/i;

/**
 * A password, key or token written in as a setting of such a file, however short or plain it is: the secret-shaped
 * values (`secrets`) miss one like `DB_PASSWORD=Summer2024!`. Only the lines the change adds; a value that stands in for
 * one, or has fewer than 6 characters, is not counted.
 */
function envPasswords(before: string, after: string): Found[] {
  const settings = (text: string) =>
    text.split(/\r?\n/).flatMap((line) => {
      const found = /^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (!found) return [];
      const written = found[2].replace(/^(["'])(.*)\1$/, "$2").replace(/\s+#.*$/, "");
      // Under a secret's name, or inside an address under any name (review of e50a1872).
      const inAddress = URL_PASSWORD.exec(written)?.[1];
      const value = ENV_SECRET_NAME.test(found[1]) || (ENV_KEY_NAME.test(found[1]) && looksRandom(written)) ? written : inAddress;
      if (value === undefined) return [];
      return value.length >= (inAddress === value ? 4 : 6) && !STANDS_IN.test(value) ? [`${found[1]}\u0000${createHash("sha256").update(`must-ask:${value}`).digest("hex").slice(0, 16)}`] : [];
    });
  const fresh = without(settings(after), settings(before));
  return fresh.length ? [{ rule: "secret", item: "credentials", about: "settings", what: "A settings file would contain a password, key or token written in as it is. Anyone who can read the code could use it.", detail: fresh.map((entry) => entry.split("\u0000")[0]).join(", "), state: fresh.join(" ") }] : [];
}

function secrets(path: string, before: string, after: string, own: readonly string[]): Found[] {
  const options = { named: !TEST.test(path) };
  const had = new Set(secretsIn(before, own, options).map(({ digest }) => digest));
  const fresh = secretsIn(after, own, options).filter(({ digest }) => !had.has(digest));
  return fresh.length ? [{ rule: "secret", item: "credentials", what: `A changed file would contain what looks like a real ${[...new Set(fresh.map(({ kind }) => kind))].join(" and ")}. Anyone who can read the code could use it.`, state: fresh.map(({ digest }) => digest).join(" ") }] : [];
}

/**
 * Secrets in what a change brings into the history besides its end state (`readHistory`, read.ts): a version of a file
 * that a later commit changed again, or a commit message. Pushing the branch publishes them as much as the end state.
 * A version the end state still has is checked with its file (`secrets`), so it is skipped here. Undefined history: the
 * app could not read all of it, and that asks.
 */
export function historyEffects(history: { versions: ReadonlyArray<{ path: string; id: string; text: string }>; before: ReadonlyMap<string, string>; messages: ReadonlyArray<{ commit: string; text: string }> } | undefined, endIds: ReadonlySet<string>, own: readonly string[], change: { from: string; to: string; tree?: string }, why?: "too_long"): MustAskEffect[] {
  if (!history) {
    const key = "unread:history";
    const what = why === "too_long"
      ? "The app ran out of time reading the earlier versions and commit messages this work brings in, so it cannot tell whether one of them holds a secret."
      : "The app could not read every earlier version and commit message this work brings in, so it cannot tell whether one of them holds a secret.";
    // For this content: a merge made again has another commit but the same tree (review of e50a1872).
    return [{ item: "rules", key, what, fingerprint: createHash("sha256").update(JSON.stringify([key, change.from, change.tree ?? change.to])).digest("hex").slice(0, 32) }];
  }
  const found = (where: string, text: string, named: boolean) => secretsIn(text, own, { named }).map(({ digest, kind }) => ({ where, digest, kind }));
  // What the path held before the change is not new in a later version of it, as in `secrets`.
  const known = new Map<string, Set<string>>();
  const had = (path: string) => {
    if (!known.has(path)) known.set(path, new Set(secretsIn(history.before.get(path) ?? "", own, { named: !TEST.test(path) }).map(({ digest }) => digest)));
    return known.get(path)!;
  };
  const inVersions = history.versions.filter(({ id }) => !endIds.has(id)).flatMap(({ path, text }) => {
    const old = had(path);
    return found(path, text, !TEST.test(path)).filter(({ digest }) => !old.has(digest));
  });
  const inMessages = history.messages.flatMap(({ text }) => found("", text, true));
  const effect = (key: string, what: string, hits: ReadonlyArray<{ digest: string; kind: string }>, path?: string): MustAskEffect => ({
    item: "credentials",
    key,
    // Review of e50a1872: sending the work back cannot take it out of the history; say what helps.
    what: `${what} what looks like a real ${[...new Set(hits.map(({ kind }) => kind))].join(" and ")}. It is published with the branch's history, so anyone who can read the code could use it. Taking it out in a later commit does not remove it from the history: what helps is a new key in place of this one, or the work done again on a fresh branch without it.`,
    fingerprint: createHash("sha256").update(JSON.stringify([key, ...[...new Set(hits.map(({ digest }) => digest))].sort()])).digest("hex").slice(0, 32),
    ...(path ? { path } : {})
  });
  const byPath = new Map<string, Array<{ digest: string; kind: string }>>();
  for (const hit of inVersions) byPath.set(hit.where, [...(byPath.get(hit.where) ?? []), hit]);
  return [
    ...[...byPath].map(([path, hits]) => effect(`secret:${path}#history`, "An earlier version of a changed file holds", hits, path)),
    ...(inMessages.length ? [effect("secret:commit-message", "A commit message holds", inMessages)] : [])
  ];
}

