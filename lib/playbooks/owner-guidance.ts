import { lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";

import { listPlaybooks } from "@/lib/mock-db";
import { isOwnerPlaybook, matchesPattern } from "@/lib/playbooks/ownership";

/** Directory entries looked at per pattern before the answer counts as unknown. */
const MAX_ENTRIES = 10_000;
/** Never hold documents. */
const DEPENDENCY_DIRS = new Set(["node_modules", ".git"]);
/** Skipped only by a pattern that could start anywhere: under `docs/**` a `build` folder can be documentation. */
const BUILD_DIRS = new Set([".next", "coverage", "dist", "build", ".data"]);

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Whether an owned pattern matches at least one regular file below `root`. The worktree is agent-writable, so no
 * symlink below the root is followed and only the yes/no answer leaves this function. When it cannot tell (entry limit,
 * unreadable directory) it says yes, so the prompt never wrongly says that there are no documents.
 */
export function ownedPatternMayExist(root: string, pattern: string, maxEntries = MAX_ENTRIES): boolean {
  const segments = pattern.split("/");
  const firstGlob = segments.findIndex((segment) => /[*?]/.test(segment));
  const prefix = firstGlob === -1 ? segments : segments.slice(0, firstGlob);

  let current = root;
  for (const [index, segment] of prefix.entries()) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      return !isMissing(error);
    }
    // A link is not a directory or a file here, so it ends the search.
    if (!stat.isDirectory()) return stat.isFile() && index === segments.length - 1;
  }

  const skipped = (name: string) => !segments.includes(name) && (DEPENDENCY_DIRS.has(name) || (!prefix.length && BUILD_DIRS.has(name)));
  const pending = [prefix.join("/")];
  let seen = 0;
  while (pending.length) {
    const relative = pending.pop()!;
    try {
      const directory = opendirSync(join(root, relative));
      try {
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (++seen > maxEntries) return true;
          const path = relative ? `${relative}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            if (!skipped(entry.name)) pending.push(path);
          } else if (entry.isFile() && matchesPattern(pattern, path)) {
            return true;
          }
        }
      } finally {
        directory.closeSync();
      }
    } catch (error) {
      if (!isMissing(error)) return true;
    }
  }
  return false;
}

/** A worktree that can be checked: a real directory, not a link. */
function isCheckable(root: string | undefined): root is string {
  if (!root) return false;
  try {
    return lstatSync(root).isDirectory();
  } catch {
    return false;
  }
}

/**
 * What every session agent is told about the project's owners: which documents are the source of truth for which area,
 * to read the related ones before changing code, and that changing an owned document needs the owner's approval.
 * With a readable `worktreeRoot`, only the owned paths that have a document there are named.
 */
export function buildOwnerGuidance(projectId: string | undefined, worktreeRoot?: string): string[] {
  if (!projectId) return [];
  const owners = listPlaybooks({ projectIds: [projectId] }).filter((playbook) => isOwnerPlaybook(playbook) && playbook.ownedPaths?.length);
  if (!owners.length) return [];
  const checkable = isCheckable(worktreeRoot);
  const listed = owners.map((owner) => ({
    owner,
    paths: checkable ? owner.ownedPaths!.filter((pattern) => ownedPatternMayExist(worktreeRoot, pattern)) : owner.ownedPaths!
  }));
  const anyDocuments = listed.some(({ paths }) => paths.length);
  const allPresent = listed.every(({ owner, paths }) => paths.length === owner.ownedPaths!.length);
  const lines = [
    "",
    "## Owner documents",
    anyDocuments
      ? "Parts of this project's specification and documentation are owned by owner playbooks. Their documents are in the repository and are the source of truth for their area. Before changing code, read the owner documents that relate to your change and follow them."
      : "Parts of this project's specification and documentation are owned by owner playbooks. None of them has documents yet.",
    ...listed.map(({ owner, paths }) => {
      const watched = owner.reviewPaths?.length ? ` Reviews changes to: ${owner.reviewPaths.slice(0, 12).join(", ")}.` : "";
      return paths.length ? `- ${owner.name} owns ${paths.join(", ")}.${watched}` : `- ${owner.name} has no documents yet.${watched}`;
    }),
    `- ${allPresent ? "Changing an owned document" : "Adding or changing a document an owner owns"} needs that owner's approval: when your work is finished the owner reviews the diff, and it may send the work back with reasons (fix them) or ask a person. Keep changes to owned documents small and say why in the commit message.`
  ];
  if (anyDocuments) {
    lines.push("- If a design or security rule in an owner document conflicts with your plan, follow the document and say so, instead of working around it.");
  }
  return lines;
}
