import { matchesAny } from "@/lib/playbooks/ownership";
import { capText, redactText } from "@/lib/playbooks/text";
import { listRepoFiles, readTextFile, repoRootFor } from "./repo-files";
import type { CollectorContext } from "./types";

const MAX_FILE_BYTES = 60_000;
const PER_FILE_CHARS = 12_000;
const TOTAL_CHARS = 36_000;

/**
 * The owner's documents, loaded from the project's repository before anything else: each file redacted and capped, plus a
 * list of owned patterns that have no file yet (so the owner knows to bootstrap them).
 */
export function collectOwnedDocuments(context: CollectorContext): string {
  const patterns = context.playbook.ownedPaths ?? [];
  if (!patterns.length) {
    return "(this playbook owns no paths)";
  }
  const root = repoRootFor(context);
  const files = listRepoFiles(root, (path) => matchesAny(patterns, path));
  const lines: string[] = [`Owned paths: ${patterns.join(", ")}`];
  if (!files.length) {
    lines.push("NO OWNED DOCUMENT EXISTS YET. Bootstrap: propose to write them from the code (short, linked).");
    return lines.join("\n");
  }
  let remaining = TOTAL_CHARS;
  const omitted: string[] = [];
  for (const path of files) {
    if (remaining <= 200) {
      omitted.push(path);
      continue;
    }
    const raw = readTextFile(root, path, MAX_FILE_BYTES);
    if (raw === undefined) {
      lines.push(`\n### ${path}\n(unreadable, binary or larger than ${MAX_FILE_BYTES} bytes)`);
      continue;
    }
    const body = capText(redactText(raw), Math.min(PER_FILE_CHARS, remaining), path);
    remaining -= body.length;
    lines.push(`\n### ${path}\n${body}`);
  }
  if (omitted.length) lines.push(`\n(documents not shown, size cap: ${omitted.join(", ")})`);
  return lines.join("\n");
}

/** Paths of the owner's existing documents (for source lists and tests). */
export function listOwnedDocumentPaths(context: CollectorContext): string[] {
  return listRepoFiles(repoRootFor(context), (path) => matchesAny(context.playbook.ownedPaths, path));
}
