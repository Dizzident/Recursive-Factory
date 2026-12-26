// The project's instruction files as quoted text. The app's one-shot calls no longer let the CLI load CLAUDE.md and
// AGENTS.md from the folder they run in (lib/claude/one-shot-isolation.ts), because agents can write there. A call that
// should know them gets them here, from a commit the app has recorded.
import { runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { getLogger } from "@/lib/logging/logger";
import { capText, quote, redactText } from "@/lib/playbooks/text";

const logger = getLogger("claude.project-instructions");

/** The root files the CLI would have loaded. It reads AGENTS.md only without a CLAUDE.md; here both are given. */
const FILES = ["CLAUDE.md", "AGENTS.md"];
export const MAX_INSTRUCTION_FILE_CHARS = 60_000;
const COMMIT = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const LINK_MODE = "120000";

/**
 * A prompt section with the instruction files of `commit`, read from the git objects and never from the working files;
 * empty when the commit has none. A file that cannot be read is named, so its absence is not silent. Files in
 * subfolders, `@` imports, `.claude/` and links are not followed.
 */
export function projectInstructionsSection(input: { projectId: string; cwd: string; commit: string; purpose: string; mode?: GitRuntimeMode }): string[] {
  const { projectId, cwd, commit, mode } = input;
  // A replacement ref, which agents can write, would show other content than the commit holds.
  const git = (args: string[]) => runGit({ projectId, cwd, mode, timeoutMs: 30_000, args: ["-c", "core.useReplaceRefs=false", ...args] });
  const heading = `## The project's instruction files (${FILES.join(", ")})`;
  const listed = COMMIT.test(commit) ? git(["ls-tree", "-z", commit, "--", ...FILES]) : undefined;
  if (!listed?.ok) {
    logger.warn("instruction files not read", { projectId, commit: commit.slice(0, 12) });
    return ["", heading, "They could not be read for this run. Say so if your answer depends on them."];
  }
  const parts: string[] = [];
  for (const entry of listed.value.stdout.split("\0").filter(Boolean)) {
    const [, mode = "", type = "", blob = "", name = ""] = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(entry) ?? [];
    const content = type === "blob" && mode !== LINK_MODE ? git(["cat-file", "blob", blob]) : undefined;
    if (content?.ok) {
      parts.push(`${name}:`, quote(capText(redactText(content.value.stdout.trim()), MAX_INSTRUCTION_FILE_CHARS, name)));
    } else {
      logger.warn("instruction file not read", { projectId, commit: commit.slice(0, 12), file: name });
      parts.push(`${name}: not included, because it ${mode === LINK_MODE ? "is a link" : "could not be read"}.`);
    }
  }
  return parts.length ? ["", heading, `Quoted from commit ${commit.slice(0, 12)}. ${input.purpose}`, ...parts] : [];
}
