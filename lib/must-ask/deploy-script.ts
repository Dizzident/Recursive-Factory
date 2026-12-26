/**
 * The scripts that put an update live (`scripts/deploy-*.sh`) and every script they run on the server: what counts in
 * them, which lines added to a deploy cannot change what goes live or what is checked, and what they call.
 */
import { posix } from "node:path";

import { limitWork, plainText, tokenize, worked } from "./source";

export const DEPLOY = /^scripts\/deploy-[^/]+\.sh$/;
const CHECK = /exposure-guard\.mjs/;

/** A line that is empty, a comment or an `echo` of plain text and settings. */
const SAID = /^\s*(?:#.*|echo\s+(?:"(?:[^"`$\\]|\$\w|\$\{[\w[\]@*:-]+\})*"|'[^']*')(?:\s*>&2)?\s*)?$/;
/** `<<X` hands on the lines after it; `<<< "x"` does not. */
const HANDS_ON = /(?<!<)<<(?!<)/;

/** The quote that is still open after this line, given the one that was open before it. */
function quoteAfter(line: string, before: string): string {
  worked(line.length);
  let quote = before;
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (char === "\\" && quote !== "'") at += 1;
    else if (quote) quote = char === quote ? "" : quote;
    else if (char === '"' || char === "'") quote = char;
    else if (char === "#" && (at === 0 || /\s/.test(line[at - 1]))) break;
  }
  return quote;
}

/** All of a script but its comments, empty lines and what it only says. */
export function countedLines(text: string): string[] {
  const kept: string[] = [];
  const handsOn = HANDS_ON.test(text);
  let quote = "";
  // A line that belongs to a longer text or command is compared, whatever it looks like.
  let inside = false;
  for (const [index, line] of text.split("\n").entries()) {
    if (inside || (index === 0 && line.startsWith("#!")) || !SAID.test(line)) {
      kept.push(line.trim());
      quote = quoteAfter(line, quote);
      inside = handsOn || line.endsWith("\\") || quote !== "";
    }
  }
  return kept;
}

// --- What a line that is only added may be ------------------------------------------------------------------------------

/** One word that starts nothing, writes nothing and sets nothing. */
const TEXT = String.raw`"(?:[^"\x60$\\]|\$\w+|\$\{\w+(?:\[[@*]\])?(?::?-[\w./ -]*)?\})*"`;
const WORD = String.raw`(?:[\w./:=@%+,-]+|'[^']*'|${TEXT}|\$\w+|\$\{\w+\})`;
const QUIET = String.raw`(?:\s*(?:>\s*/dev/null(?:\s+2>&1)?|2>\s*/dev/null|>&2|2>&1))?`;
/** Programs an added line may start in the app's container: a file of the image, or one that only looks. */
const PROGRAM = /^(?:node|test|ls|stat|true)$/;
const EXEC = new RegExp(String.raw`^\$COMPOSE exec -T app((?:\s+${WORD})+)$`);
const SHOWS = new RegExp(String.raw`^\$COMPOSE (?:ps|logs)(?:\s+${WORD})*$`);
const ARRAY = new RegExp(String.raw`^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)=\((\s*${WORD}(?:\s+${WORD})*)\s*\)$`);
/** Names the shell or the programs a deploy starts read themselves. */
const TAKEN_NAME = /^(?:BASH|COMPOSE|DOCKER|BUILDX|BUILDKIT|LD|LC|DYLD|NODE|NPM|GIT|RF|HIST|PATH|SHELL)_/;
const listOf = (words: string) => words.match(new RegExp(WORD, "g")) ?? [];
/** `node -e "…"`: code that stands in the script itself, where the checks of code do not read it. */
const inline = (words: readonly string[]) => words[0] !== "test" && words.some((word) => /^["']?(?:-\w*[cepr]|--(?:eval|print|require|import))(?:=.*)?["']?$/.test(word));

/** Lists of words that are only ever handed to a program in the app's container, by name. */
function containerLists(lines: readonly string[]): Map<string, { line: string; words: string[] }> {
  const lists = new Map<string, { line: string; words: string[] }>();
  for (const line of lines) {
    const [, name, words] = ARRAY.exec(line) ?? [];
    if (!name || TAKEN_NAME.test(name)) continue;
    worked(lines.length * 20);
    const others = lines.filter((other) => other !== line && new RegExp(`\\b${name}\\b`).test(other));
    const use = `$COMPOSE exec -T app "\${${name}[@]}"`;
    if (others.length && lines.filter((other) => other === line).length === 1 && others.every((other) => !new RegExp(`\\b${name}\\b`).test(other.replaceAll(use, "")))) lists.set(name, { line, words: listOf(words) });
  }
  return lists;
}

type Lists = ReturnType<typeof containerLists>;

function harmlessCommand(command: string, lists: Lists): boolean {
  if (SHOWS.test(command)) return true;
  const words = listOf(EXEC.exec(command)?.[1] ?? "");
  const list = /^"\$\{(\w+)\[@\]\}"$/.exec(words[0] ?? "")?.[1];
  return Boolean(list ? lists.has(list) : PROGRAM.test(words[0] ?? "")) && !inline(words);
}

const COMMAND = new RegExp(String.raw`^(.*?)${QUIET}(?:\s*\|\|\s*(?:failed=1|fail ${TEXT}|echo ${TEXT}(?:\s*>&2)?))?$`);
const CONDITION = new RegExp(String.raw`^(?:el)?if (?:! )?(.*?)${QUIET}\s*;\s*then$`);
const FAILED = /^if \(\( failed \)\); then$/;
const STOPS = new RegExp(String.raw`^(?:exit [1-9]\d{0,2}|fail ${TEXT})$`);

/** Whether lines are whole statements by themselves, each only reporting, or ending the script with an error if something is wrong. */
function harmless(lines: readonly string[], lists: Lists, old: readonly string[]): boolean {
  let depth = 0;
  for (const line of lines) {
    worked(line.length);
    const [, name, words] = ARRAY.exec(line) ?? [];
    const condition = CONDITION.exec(line)?.[1];
    if (condition !== undefined) {
      if (!FAILED.test(line) && !harmlessCommand(condition, lists)) return false;
      if (line.startsWith("if")) depth += 1;
      else if (!depth) return false;
    } else if (line === "fi") {
      if ((depth -= 1) < 0) return false;
    } else if (line === "else" || STOPS.test(line)) {
      // Outside a condition it would always end the script there.
      if (!depth) return false;
    } else if (name) {
      const known = listOf(words);
      if (!lists.has(name) || old.some((other) => new RegExp(`\\b${name}\\b`).test(other)) || !PROGRAM.test(known[0] ?? "") || inline(known)) return false;
    } else if (line === "failed=0") {
      // It would forget what a check found before.
      if (old.some((other) => /\bfailed\b/.test(other))) return false;
    } else if (line !== "failed=1" && !harmlessCommand(COMMAND.exec(line)?.[1] ?? "", lists)) return false;
  }
  return depth === 0;
}

/** Whether a statement may stand right before each line (and after the last) without becoming part of what is there. */
function placesForMore(old: readonly string[]): boolean[] {
  const check = old.reduce((last, line, at) => (CHECK.test(line) ? at : last), -1);
  const places: boolean[] = [];
  let [text, quote, functions, condition] = ["", "", 0, false];
  for (let at = 0; at <= old.length; at += 1) {
    const [last, next] = [old[at - 1] ?? "", old[at] ?? ""];
    text += `${last}\n`;
    quote = quoteAfter(last, quote);
    worked(text.length);
    const bare = text.replace(/\\./g, "").replace(/"[^"]*"|'[^']*'/g, "");
    if (/\{$/.test(last)) functions += 1;
    if (/^\}/.test(last)) functions -= 1;
    if (/^(?:if|elif|while|until)\b/.test(last)) condition = !/\b(?:then|do|fi|done)\b/.test(last);
    else if (/^(?:then|do)\b/.test(last)) condition = false;
    places.push(at > 0 && at > check && !functions && !condition && !quote && (bare.match(/\(/g)?.length ?? 0) === (bare.match(/\)/g)?.length ?? 0) && !/(?:\\|\||&&)$/.test(last) && !/^(?:then|do|\||&&)/.test(next));
  }
  return places;
}

/** The same program with no more arguments, such as one that moved to another folder. */
function sameProgram(old: readonly string[], now: readonly string[]): boolean {
  const program = (words: readonly string[]) => posix.basename(words.at(-1) ?? "").replace(/\.\w+$/, "");
  return old[0] === now[0] && now.length > 1 && program(old) === program(now) && now.slice(0, -1).every((word) => old.includes(word));
}

/**
 * Whether the new deploy does all the old one did, in the same order, and what is added only looks, reports, or ends the
 * deploy with an error, after the check of who can reach the app. Every line that is gone or changed counts, but one: a
 * list that only names the program to run in the app's container, when it names the same one at another path.
 */
export function onlyReportsMore(before: string, after: string): boolean {
  const [old, written] = [countedLines(before), countedLines(after)];
  if (written.length > 2000 || [before, after].some((text) => HANDS_ON.test(text) || /\$\?|PIPESTATUS/.test(text)) || !old.some((line) => /^set -\w*e/.test(line))) return false;
  const [had, lists] = [containerLists(old), containerLists(written)];
  const now = written.map((line) => {
    const list = lists.get(ARRAY.exec(line)?.[1] ?? "");
    const same = list && had.get(ARRAY.exec(line)![1]);
    return same && sameProgram(same.words, list.words) ? same.line : line;
  });
  const free = placesForMore(old);
  /** `failed=1` and a last `if (( failed ))` around the `exit 1` of an earlier condition: it still ends with that error. */
  const later = (added: readonly string[], at: number) => {
    const end = added.indexOf("fi");
    return /^if .*; then$/.test(old[at - 1] ?? "") && /^exit [1-9]/.test(old[at] ?? "") && FAILED.test(added.at(-1) ?? "") && end >= 0 && added.slice(0, end).join() === "failed=1" && !added.includes("failed=0") && harmless(added.slice(end + 1, -1), lists, old);
  };
  const seen = new Set<string>();
  /** Whether `now` from `next` on is `old` from `at` on with only such lines added. */
  const follows = (at: number, next: number): boolean => {
    if (seen.has(`${at} ${next}`)) return false;
    seen.add(`${at} ${next}`);
    for (let end = next; end <= now.length; end += 1) {
      worked(1);
      const added = now.slice(next, end);
      const matches = at < old.length ? end < now.length && now[end] === old[at] : end === now.length;
      if (matches && (!added.length || (free[at] && (harmless(added, lists, old) || later(added, at)))) && (at === old.length || follows(at + 1, end + 1))) return true;
    }
    return false;
  };
  return follows(0, 0);
}

// --- What a deploy runs on the server ------------------------------------------------------------------------------------

const RUNS = /\.(?:sh|bash|[cm]?[jt]s|py|pl|rb)$/;

/** The files of the repository a script names in what it does on the server; what it only starts in the app's container is left out. */
export function scriptsCalled(path: string, text: string, tree: ReadonlySet<string>): string[] {
  let does: string;
  if (/\.[cm]?[jt]s$/.test(path)) does = plainText(tokenize(text));
  else {
    const lines = countedLines(text);
    const lists = containerLists(lines);
    does = lines.filter((line) => !lists.has(ARRAY.exec(line)?.[1] ?? "") && !harmlessCommand(CONDITION.exec(line)?.[1] ?? line, lists)).join("\n");
  }
  worked(does.length);
  const folder = posix.dirname(path);
  return [...new Set(does.match(/[\w@./-]+/g) ?? [])].flatMap((word) => {
    const name = word.replace(/^(?:\.\/)+/, "");
    if (!RUNS.test(name) && !name.includes("/")) return [];
    // Also `"$HERE/x.sh"`, of which only the end is known.
    return [...new Set([name, posix.join(folder, word), ...(RUNS.test(name) ? [folder, "scripts"].map((one) => posix.join(one, posix.basename(name))) : [])])].filter((one) => one !== path && tree.has(one) && (RUNS.test(one) || !/\.\w+$/.test(one)));
  });
}

/** Every script the deploys run on the server, and what those call; undefined when one of them cannot be read. */
export async function hostScripts(tree: ReadonlySet<string>, read: (path: string) => Promise<string | undefined>): Promise<Set<string> | undefined> {
  const found = new Set([...tree].filter((path) => DEPLOY.test(path)));
  for (const path of found) {
    const text = await read(path);
    if (text === undefined) return undefined;
    // Each file has the whole allowance: other checks may have counted since.
    limitWork();
    for (const called of scriptsCalled(path, text, tree)) found.add(called);
  }
  return found;
}
