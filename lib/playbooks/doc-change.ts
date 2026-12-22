import { normalizeRepoPath, splitOwnedPaths } from "@/lib/playbooks/ownership";
import type { Playbook, ProposedDocChange } from "@/lib/types";

export const MAX_DOC_FILES = 12;
export const MAX_DOC_FILE_CHARS = 60_000;

/** JSON Schema fragment for an owner's proposed change to its own documents. */
export const DOC_CHANGE_SCHEMA = {
  type: "object",
  description: "Only when the documents you own must change. Per file give the FULL new content, or a unified diff.",
  properties: {
    files: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string", description: "Repository-relative path inside your owned paths." },
          content: { type: "string", description: "The full new content of the file." },
          unifiedDiff: { type: "string", description: "A unified diff, instead of content." }
        },
        required: ["path"]
      }
    },
    reason: { type: "string" }
  },
  required: ["files", "reason"]
};

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export interface ParsedDocChange {
  change?: ProposedDocChange;
  /** Paths dropped because they are outside the owner's ownedPaths (or unsafe). */
  rejectedPaths: string[];
}

/** Validates a proposed change: safe paths only, inside `ownedPaths`, content or diff per file. */
export function parseDocChange(raw: unknown, owner: Pick<Playbook, "ownedPaths">): ParsedDocChange {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { rejectedPaths: [] };
  const obj = raw as Record<string, unknown>;
  const files: ProposedDocChange["files"] = [];
  const rejectedPaths: string[] = [];
  const entries = Array.isArray(obj.files) ? obj.files.slice(0, MAX_DOC_FILES) : [];
  const paths = entries.map((entry) => text((entry as Record<string, unknown> | null)?.path, 300));
  const { allowed } = splitOwnedPaths(owner, paths);
  entries.forEach((entry, index) => {
    const item = (entry ?? {}) as Record<string, unknown>;
    const path = paths[index];
    const normalized = normalizeRepoPath(path);
    if (!normalized || !allowed.includes(path)) {
      if (path) rejectedPaths.push(path);
      return;
    }
    const content = typeof item.content === "string" ? item.content.slice(0, MAX_DOC_FILE_CHARS) : undefined;
    const unifiedDiff = typeof item.unifiedDiff === "string" ? item.unifiedDiff.slice(0, MAX_DOC_FILE_CHARS) : undefined;
    if (content === undefined && !unifiedDiff) return;
    files.push({ path: normalized, ...(content !== undefined ? { content } : { unifiedDiff }) });
  });
  const reason = text(obj.reason, 1000).trim();
  return { change: files.length && reason ? { files, reason } : undefined, rejectedPaths };
}

/** A block no line of the content can close, indented or not: its fence is longer than every backtick run inside. */
function fenced(content: string, info = ""): string {
  const longest = (content.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${content}\n${fence}`;
}

/** The brief a documentation session receives: exactly which files to write and what they should contain. */
export function describeDocChange(change: ProposedDocChange): string {
  const lines = [
    `Documentation change approved by the owner. Reason: ${change.reason}`,
    "Change ONLY the files listed here, in the documentation folders of the repository. Do not change code. Keep documents short and linked to code paths instead of copying code. Commit when done.",
    ""
  ];
  for (const file of change.files) {
    lines.push(`### ${file.path}`);
    lines.push(file.content !== undefined ? `Write this full content:\n${fenced(file.content)}` : `Apply this unified diff:\n${fenced(file.unifiedDiff ?? "", "diff")}`);
  }
  return lines.join("\n");
}
