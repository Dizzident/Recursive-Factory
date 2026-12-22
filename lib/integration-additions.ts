/**
 * The two append-only logs every session adds to. Independent additions at the same spot conflict in git, so integration
 * keeps both blocks. Only true additions qualify: a hunk that had any line in the common base is left to the session.
 */

/** Which block goes first: the change log is newest first, the plan grows at the bottom. */
const ADDITION_FILES = new Map<string, "branch_first" | "integration_first">([
  ["docs/security/change-log.md", "branch_first"],
  ["IMPLEMENTATION_PLAN.md", "integration_first"]
]);

const MARKER_LIKE = /^(?:<{7}|\|{7}|={7}|>{7})/;

export function additionsOnlyFile(path: string): boolean {
  return ADDITION_FILES.has(path);
}

/**
 * Whether one version of a file can be merged by lines without changing any of them: UTF-8 text with LF line ends and a
 * final newline, and no line that could be mistaken for a conflict marker.
 */
export function isMergeableText(content: string): boolean {
  // U+FFFD is what decoding leaves of bytes that are not UTF-8: writing it back would change them.
  return content.endsWith("\n") && !/[\r\0\ufffd]/.test(content) && !content.split("\n").some((line) => MARKER_LIKE.test(line));
}

/**
 * Resolves `git checkout --conflict=diff3` output. `ours` is the integration branch, `theirs` the branch being merged.
 * Returns nothing unless every hunk has an empty base section and the whole text parses.
 */
export function resolveAdditionsOnly(path: string, conflicted: string): string | undefined {
  const order = ADDITION_FILES.get(path);
  if (!order || !conflicted.endsWith("\n")) return undefined;
  const output: string[] = [];
  let ours: string[] = [];
  let theirs: string[] = [];
  let section: "outside" | "ours" | "base" | "theirs" = "outside";
  let hunks = 0;
  for (const line of conflicted.slice(0, -1).split("\n")) {
    if (section === "outside" && /^<{7} /.test(line)) {
      section = "ours";
      ours = [];
      theirs = [];
    } else if (section === "ours" && /^\|{7} /.test(line)) {
      section = "base";
    } else if (section === "base" && line === "=======") {
      section = "theirs";
    } else if (section === "theirs" && /^>{7} /.test(line)) {
      section = "outside";
      hunks += 1;
      for (const block of order === "branch_first" ? [theirs, ours] : [ours, theirs]) {
        for (const kept of block) output.push(kept);
      }
    } else if (MARKER_LIKE.test(line) || section === "base") {
      return undefined;
    } else {
      (section === "ours" ? ours : section === "theirs" ? theirs : output).push(line);
    }
  }
  return section === "outside" && hunks ? `${output.join("\n")}\n` : undefined;
}
