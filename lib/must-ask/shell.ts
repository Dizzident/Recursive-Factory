import { worked } from "./source";

/** Reads command lines word by word, in one pass: a pattern over a whole line could take minutes on a long one. */

/** The commands of a line, each as its words; `next` in the list is the one its output goes to, when it is piped. */
export function commandsIn(line: string): string[][] {
  worked(line.length);
  const commands: string[][] = [[]];
  let word = "";
  let quote = "";
  const end = () => {
    if (word) commands.at(-1)!.push(word);
    word = "";
  };
  for (let at = 0; at < line.length; at += 1) {
    const char = line[at];
    if (char === "\\" && quote !== "'") {
      word += line[at + 1] ?? "";
      at += 1;
    } else if (quote) {
      if (char === quote) quote = "";
      else word += char;
    } else if (char === '"' || char === "'") quote = char;
    else if (/\s/.test(char)) end();
    else if (/[;|&()`\n]/.test(char)) {
      end();
      commands.push([]);
    } else word += char;
  }
  end();
  const words = commands.filter((command) => command.length);
  // `sh -c "git push --force"` and `"$(git push --force)"`: a word that holds a command of its own.
  const runs = (command: readonly string[]) => command.some((one) => /(?:^|\/)(?:sh|bash|zsh|fish|eval|ssh|xargs|exec)$/.test(one));
  return [...words, ...words.flatMap((command) => command.filter((one) => /\s/.test(one) && (runs(command) || /\$\(|`/.test(one))).flatMap(commandsIn))];
}

export type GitRule = (args: readonly string[]) => boolean;

const FORCES = /^(?:-(?!-)\w*f\w*|--force(?:-.*)?(?:=.*)?|--mirror|--delete|-d|--prune|\+[\w$@].*|:[\w$].*)$/;
const REFS_MAIN = /^(?:refs\/heads\/)?(?:main|rf\/integration)$/;

/** What follows `git push`, `git branch` and so on: whether it drops commits that are there. */
export const FORCED_COMMAND: GitRule = ([command, ...args]) => {
  if (command === "push" || command === "send-pack") return args.some((arg) => FORCES.test(arg));
  if (command === "filter-branch" || command === "filter-repo") return true;
  if (command === "update-ref") return args.some((arg) => REFS_MAIN.test(arg));
  return command === "branch" && args.some((arg) => /^(?:-(?!-)\w*[fMD]\w*|--force)$/.test(arg)) && args.some((arg) => REFS_MAIN.test(arg));
};

const COMMANDS = /^(?:push|send-pack|filter-branch|filter-repo|update-ref|branch)$/;

/** Whether one of the words is `git` and what it is told to do matches. */
export function gitCommand(words: readonly string[], rule: GitRule): boolean {
  const git = words.findIndex((word) => /(?:^|\/)git$/.test(word));
  if (git < 0) return false;
  const at = words.findIndex((word, index) => index > git && COMMANDS.test(word));
  return at > 0 && rule(words.slice(at));
}
