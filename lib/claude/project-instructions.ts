// The project's instruction files as quoted text. The app's one-shot calls no longer let the CLI load CLAUDE.md and
// AGENTS.md from the folder they run in (lib/claude/one-shot-isolation.ts), because agents can write there. A call that
// should know them gets them here, from a commit the app has recorded.
import { createHash } from "node:crypto";

import { HARDENING_ARGS, resolveGitMode } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { capText, quote, redactText } from "@/lib/playbooks/text";
import { runAsProjectUserAsync } from "@/lib/project-user-runtime";

const logger = getLogger("claude.project-instructions");

/** The root files the CLI would have loaded. It reads AGENTS.md only without a CLAUDE.md; here both are given. */
const FILES = ["CLAUDE.md", "AGENTS.md"];
export const MAX_INSTRUCTION_FILE_CHARS = 60_000;
const MAX_OBJECT_BYTES = 1024 * 1024;
/** For all git commands of one section together: an agent can make git wait on a file of the repository. */
const TIME_LIMIT_MS = 10_000;
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REGULAR_FILE = /^100(?:644|755)$/;

interface Input {
  projectId: string;
  cwd: string;
  commit: string;
  purpose: string;
  mode?: GitRuntimeMode;
  timeLimitMs?: number;
}

/**
 * Git reads the objects from a repository agents can write, and does not check a file's content against its id. So every
 * object on the way is hashed here: the recorded commit, the root folder it names, and the file that folder names.
 */
function checkedObject(id: string, type: "commit" | "tree" | "blob", content: Buffer): Buffer {
  const hash = createHash(id.length === 40 ? "sha1" : "sha256").update(`${type} ${content.length}\0`).update(content).digest("hex");
  if (hash !== id) throw new Error(`The ${type} ${id.slice(0, 12)} does not have the content its id stands for.`);
  return content;
}

interface Entry {
  mode: string;
  id: string;
  name: string;
}

/** The entries of `git ls-tree -z`, and the bytes of the folder object they were printed from. */
function parseTree(listing: string): { entries: Entry[]; content: Buffer } {
  const entries = listing.split("\0").filter(Boolean).map((line): Entry => {
    const [, mode, id, name] = /^0*(\d+) \w+ ([0-9a-f]+)\t(.*)$/s.exec(line) ?? [];
    if (!mode || !name) throw new Error("The folder listing could not be read.");
    return { mode, id: id!, name };
  });
  return { entries, content: Buffer.concat(entries.flatMap(({ mode, id, name }) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(id, "hex")])) };
}

/** Text that is not valid UTF-8 does not survive the runner's decoding: its hash then differs and it is not quoted. */
async function readFiles({ projectId, cwd, commit, timeLimitMs = TIME_LIMIT_MS }: Input): Promise<Array<{ name: string; text?: string }>> {
  if (!OBJECT_ID.test(commit)) throw new Error("Not a full commit id.");
  const deadline = Date.now() + timeLimitMs;
  const git = async (...args: string[]) => {
    const result = await runAsProjectUserAsync({
      projectId,
      cwd,
      command: "git",
      // Without the setting, a replacement ref, which agents can write, would hide the real object and make this fail.
      args: [...HARDENING_ARGS, "-c", "core.useReplaceRefs=false", ...args],
      timeoutMs: Math.max(1, deadline - Date.now()),
      maxStdoutBytes: MAX_OBJECT_BYTES
    });
    if (result.status !== 0 || result.timedOut || result.overflowed) throw new Error(`git ${args[0]} ${result.timedOut ? "took too long" : "failed"}.`);
    return result.stdout;
  };
  const head = checkedObject(commit, "commit", Buffer.from(await git("cat-file", "commit", commit))).toString();
  const root = /^tree ([0-9a-f]+)\n/.exec(head)?.[1] ?? "";
  const { entries, content } = parseTree(await git("ls-tree", "-z", root));
  checkedObject(root, "tree", content);
  const files: Array<{ name: string; text?: string }> = [];
  for (const { name, mode, id } of entries.filter((entry) => FILES.includes(entry.name)).sort((a, b) => FILES.indexOf(a.name) - FILES.indexOf(b.name))) {
    files.push(REGULAR_FILE.test(mode) ? { name, text: checkedObject(id, "blob", Buffer.from(await git("cat-file", "blob", id))).toString() } : { name });
  }
  return files;
}

/**
 * A prompt section with the instruction files of `commit`, read from the git objects and never from the working files;
 * empty when the commit has none. When they cannot be read, or an object is not what its id says, the section says so
 * and quotes nothing. Files in subfolders, `@` imports, `.claude/` and links are not followed.
 */
export async function projectInstructionsSection(input: Input): Promise<string> {
  if (resolveGitMode(input.mode) === "mock") return "";
  const heading = `## The project's instruction files (${FILES.join(", ")})`;
  const commit = input.commit.slice(0, 12);
  let files: Awaited<ReturnType<typeof readFiles>>;
  try {
    files = await readFiles(input);
  } catch (error) {
    logger.warn("instruction files not read", { projectId: input.projectId, commit, error: serializeError(error) });
    return `${heading}\nThey could not be read and checked for this run. Say so if your answer depends on them.`;
  }
  if (!files.length) return "";
  const parts = files.map(({ name, text }) =>
    text === undefined
      ? `${name}: not included, because it is a link or another kind of entry, not a file.`
      : `${name}:\n${quote(capText(redactText(text.trim()), MAX_INSTRUCTION_FILE_CHARS, name))}`
  );
  return [heading, `Quoted from commit ${commit}. ${input.purpose}`, ...parts].join("\n");
}
