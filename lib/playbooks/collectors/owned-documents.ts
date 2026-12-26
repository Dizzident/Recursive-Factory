import { lstatSync } from "node:fs";
import { join } from "node:path";

import { isInstructionsFile, readAcceptedInstructions } from "@/lib/playbooks/builder-instructions";
import { APP_LOG, DECISIONS_DIR, DECISIONS_INDEX, FROZEN_CHANGE_LOG, GAPS_DIR, GAPS_INDEX } from "@/lib/records/app-written";
import { DECISION_NAME, GAP_NAME } from "@/lib/records/indexes";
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
 * Files an owner is not shown one by one, where the project keeps what replaces them (decision 0060): the change log agents
 * wrote, frozen once the app writes its own, and each known gap's or decision record's own file once the app writes their
 * index, which is shown instead. A project without the replacement still gets the files. The note names what is left out.
 */
const LISTED_ELSEWHERE: Array<{ applies: (path: string) => boolean; when: string; note: string }> = [
  { applies: (path) => path === FROZEN_CHANGE_LOG, when: APP_LOG, note: `${FROZEN_CHANGE_LOG} (frozen history; the app writes ${APP_LOG} since 2026-12-26)` },
  { applies: (path) => path.startsWith(`${GAPS_DIR}/`) && GAP_NAME.test(path.slice(GAPS_DIR.length + 1)), when: GAPS_INDEX, note: `${GAPS_DIR}/*.md (listed in ${GAPS_INDEX}; read a gap's own file for its whole text)` },
  { applies: (path) => path.startsWith(`${DECISIONS_DIR}/`) && DECISION_NAME.test(path.slice(DECISIONS_DIR.length + 1)), when: DECISIONS_INDEX, note: `${DECISIONS_DIR}/*.md (listed in ${DECISIONS_INDEX}; read a record's own file for its whole text)` }
];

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
  const keeps = (path: string) => {
    try {
      return lstatSync(join(root, path)).isFile();
    } catch {
      return false;
    }
  };
  const listedElsewhere = LISTED_ELSEWHERE.filter((rule) => files.some(rule.applies) && keeps(rule.when));
  // Overviews and indexes first, so the shared room shows the map of every folder before any one long document.
  const entry = (path: string) => /(?:^|\/)(?:overview|index)\.md$/.test(path);
  const kept = files.filter((path) => !listedElsewhere.some((rule) => rule.applies(path)));
  const shownFiles = [...kept.filter(entry), ...kept.filter((path) => !entry(path))];
  if (listedElsewhere.length) lines.push(`Not shown one by one: ${listedElsewhere.map((rule) => rule.note).join("; ")}.`);
  let remaining = TOTAL_CHARS;
  const omitted: string[] = [];
  for (const path of shownFiles) {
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
