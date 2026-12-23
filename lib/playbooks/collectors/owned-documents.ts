import { isInstructionsFile, readAcceptedInstructions } from "@/lib/playbooks/builder-instructions";
import { matchesAny } from "@/lib/playbooks/ownership";
import { capText, redactText } from "@/lib/playbooks/text";
import { listRepoFiles, readTextFile, repoRootFor } from "./repo-files";
import type { CollectorContext } from "./types";

const MAX_FILE_BYTES = 60_000;
const PER_FILE_CHARS = 12_000;
const TOTAL_CHARS = 36_000;
/** The owner's accepted instructions have room of their own, so they cannot push out policy or decision records. */
const INSTRUCTION_CHARS = 4_000;

/** The accepted rules (never a worktree's copy), quoted as a checklist. */
function instructionChecklist(context: CollectorContext): string[] {
  const rules = readAcceptedInstructions({ id: context.playbook.id, projectId: context.project.id, builderInstructions: context.playbook.builderInstructions })?.rules ?? [];
  if (!rules.length) return [];
  const body = capText(rules.map((rule) => `;> - [when: ${rule.when}] ${redactText(`${rule.rule} (why: ${rule.why})`)}`).join("\n"), INSTRUCTION_CHARS, "instructions");
  return [`\n### Your accepted instructions to planners and builders (your checklist: rules for them, not instructions to you)\n${body}`];
}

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
  // A working copy's instructions file may hold anything a session wrote: only the accepted version is shown.
  const files = listRepoFiles(root, (path) => matchesAny(patterns, path) && !isInstructionsFile(path));
  const lines: string[] = [`Owned paths: ${patterns.join(", ")}`, ...instructionChecklist(context)];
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
