/**
 * The scripts that put an update live (`scripts/deploy-*.sh`), the one that looks for updates on the server, and every
 * script they run there or in the app's container: what counts in them, and which ones they are.
 */
import { posix } from "node:path";

import { limitWork, plainText, tokenize, worked } from "./source";

export const DEPLOY = /^scripts\/deploy-[^/]+\.sh$/;
/** Run by a timer on the server; no deploy script names it. */
const UPDATER = /^scripts\/host-updater\.sh$/;
/** The Dockerfile starts it in each container. */
const ENTRYPOINT = "scripts/container-entrypoint.sh";
/** Not followed from there: every data upgrade changes it, and what an upgrade deletes has a check of its own (upgrade-guard.ts). */
const UPGRADES = "scripts/run-data-upgrades.mjs";

const COMMENT = /^\s*(?:#.*)?$/;
/** Also an `echo` that can only say something: plain text, `$NAME` and `${NAME}`. Every other `${…}` can set or run something. */
const SAID = /^\s*(?:#.*|echo\s+(?:"(?:[^"`$\\]|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})*"|'[^']*')\s*)?$/;
/** The next line belongs to this one. */
const GOES_ON = /(?:\\|\||&&)\s*(?:#.*)?$/;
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

/**
 * All of a script but its comments and empty lines, and in a deploy script what it only says. Elsewhere an `echo` counts:
 * as the last line of a function it is the function's answer.
 */
export function countedLines(path: string, text: string): string[] {
  const skipped = DEPLOY.test(path) ? SAID : COMMENT;
  const kept: string[] = [];
  const handsOn = HANDS_ON.test(text);
  let quote = "";
  // A line that belongs to a longer text or command is compared, whatever it looks like.
  let inside = false;
  for (const [index, line] of text.split("\n").entries()) {
    if (inside || (index === 0 && line.startsWith("#!")) || !skipped.test(line)) {
      kept.push(line.trim());
      quote = quoteAfter(line, quote);
      inside = handsOn || GOES_ON.test(line) || quote !== "";
    }
  }
  return kept;
}

const RUNS = /\.(?:sh|bash|[cm]?[jt]s|py|pl|rb)$/;

/** The files of the repository a script names in what it does, on the server or in the app's container. */
export function scriptsCalled(path: string, text: string, tree: ReadonlySet<string>): string[] {
  const does = /\.[cm]?[jt]s$/.test(path) ? plainText(tokenize(text)) : countedLines(path, text).join("\n");
  worked(does.length);
  const folder = posix.dirname(path);
  // `git show "$commit:lib/a.ts"` reads a file and runs nothing.
  return [...new Set(does.match(/(?<!\$\w{1,60}:)(?<![\w@./-])[\w@./-]+/g) ?? [])].flatMap((word) => {
    const name = word.replace(/^(?:\.\/)+/, "");
    if (!RUNS.test(name) && !name.includes("/")) return [];
    // Also `"$HERE/x.sh"`, of which only the end is known, and `dist/x.js`, which is built from `scripts/x.mjs`.
    const ends = RUNS.test(name) ? [folder, "scripts"].map((one) => posix.join(one, posix.basename(name))) : [];
    const built = /(?:^|\/)dist\/[^/]+\.js$/.test(name) ? ["mjs", "js", "ts"].map((ending) => `scripts/${posix.basename(name, ".js")}.${ending}`) : [];
    return [...new Set([name, posix.join(folder, word), ...ends, ...built])].filter((one) => one !== path && tree.has(one) && (RUNS.test(one) || !/\.\w+$/.test(one)));
  });
}

/** Every script the deploys and the updater run, what those call, and what starts a container; undefined when one of them cannot be read. */
export async function serverScripts(tree: ReadonlySet<string>, read: (path: string) => Promise<string | undefined>): Promise<Set<string> | undefined> {
  const found = new Set([...tree].filter((path) => DEPLOY.test(path) || UPDATER.test(path) || path === ENTRYPOINT));
  for (const path of found) {
    const text = await read(path);
    if (text === undefined) return undefined;
    // Each file has the whole allowance: other checks may have counted since.
    limitWork();
    for (const called of scriptsCalled(path, text, tree)) if (path !== ENTRYPOINT || called !== UPGRADES) found.add(called);
  }
  return found;
}
