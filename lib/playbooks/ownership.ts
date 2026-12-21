import type { Playbook } from "@/lib/types";

/**
 * CODEOWNERS-style path ownership for owner playbooks. Patterns are repository-relative globs:
 * `*` matches within one path segment, `**` any number of segments, `?` one character.
 * A pattern ending in `/` or naming a directory without a glob owns everything below it.
 */
export const MAX_PATTERNS = 50;
export const MAX_PATTERN_LENGTH = 200;

/** Normalises a repo-relative path: forward slashes, no leading `./` or `/`. Returns undefined for unsafe paths. */
export function normalizeRepoPath(input: string): string | undefined {
  const raw = input.trim().replace(/\\/g, "/");
  if (!raw || raw.includes("\0") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") return undefined;
    parts.push(part);
  }
  return parts.length ? parts.join("/") : undefined;
}

/** Normalises one pattern; undefined when it is empty, absolute or climbs out of the repository. */
export function normalizePattern(input: string): string | undefined {
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_PATTERN_LENGTH) return undefined;
  const dir = trimmed.endsWith("/");
  const normalized = normalizeRepoPath(trimmed);
  if (!normalized) return undefined;
  return dir ? `${normalized}/**` : normalized;
}

/** Validates and normalises a pattern list; returns the cleaned patterns and the problems found. */
export function parsePatterns(label: string, input: readonly string[] | undefined): { patterns: string[]; errors: string[] } {
  const errors: string[] = [];
  const patterns: string[] = [];
  const list = input ?? [];
  if (list.length > MAX_PATTERNS) errors.push(`${label}: at most ${MAX_PATTERNS} patterns.`);
  for (const entry of list.slice(0, MAX_PATTERNS)) {
    if (typeof entry !== "string" || !entry.trim()) {
      errors.push(`${label}: empty pattern.`);
      continue;
    }
    const normalized = normalizePattern(entry);
    if (!normalized) {
      errors.push(`${label}: "${entry.slice(0, 60)}" must be a repository-relative path pattern (no "..", no absolute path).`);
      continue;
    }
    if (!patterns.includes(normalized)) patterns.push(normalized);
  }
  return { patterns, errors };
}

const compiled = new Map<string, RegExp>();

function toRegExp(pattern: string): RegExp {
  const cached = compiled.get(pattern);
  if (cached) return cached;
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          source += "(?:.*/)?"; // `**/` also matches zero segments
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A pattern without a glob that names a directory owns what is below it.
  const regexp = new RegExp(`^${source}(?:/.*)?$`);
  compiled.set(pattern, regexp);
  return regexp;
}

export function matchesPattern(pattern: string, path: string): boolean {
  const normalizedPath = normalizeRepoPath(path);
  const normalizedPattern = normalizePattern(pattern);
  if (!normalizedPath || !normalizedPattern) return false;
  return toRegExp(normalizedPattern).test(normalizedPath);
}

export function matchesAny(patterns: readonly string[] | undefined, path: string): boolean {
  return (patterns ?? []).some((pattern) => matchesPattern(pattern, path));
}

export type OwnerLike = Pick<Playbook, "id" | "name" | "projectId" | "ownedPaths" | "reviewPaths"> & Partial<Pick<Playbook, "owner" | "enabled">>;

export function isOwnerPlaybook(playbook: Pick<Playbook, "owner" | "ownedPaths" | "reviewPaths">): boolean {
  return playbook.owner === true || Boolean(playbook.ownedPaths?.length) || Boolean(playbook.reviewPaths?.length);
}

export interface OwnerMatch {
  playbook: OwnerLike;
  /** Files under its ownedPaths. */
  owned: string[];
  /** Files under its reviewPaths (and not owned). */
  watched: string[];
}

/** Which owners must look at a set of changed files; owners with no match are left out. Order follows the input. */
export function findOwnersForPaths<T extends OwnerLike>(playbooks: readonly T[], files: readonly string[]): Array<OwnerMatch & { playbook: T }> {
  const matches: Array<OwnerMatch & { playbook: T }> = [];
  for (const playbook of playbooks) {
    const owned: string[] = [];
    const watched: string[] = [];
    for (const file of files) {
      if (matchesAny(playbook.ownedPaths, file)) owned.push(file);
      else if (matchesAny(playbook.reviewPaths, file)) watched.push(file);
    }
    if (owned.length || watched.length) matches.push({ playbook, owned, watched });
  }
  return matches;
}

/** Whether every path of a proposed documentation change is inside the owner's ownedPaths. */
export function splitOwnedPaths(playbook: Pick<Playbook, "ownedPaths">, paths: readonly string[]): { allowed: string[]; rejected: string[] } {
  const allowed: string[] = [];
  const rejected: string[] = [];
  for (const path of paths) {
    const normalized = normalizeRepoPath(path);
    (normalized && matchesAny(playbook.ownedPaths, normalized) ? allowed : rejected).push(path);
  }
  return { allowed, rejected };
}

function literalPrefix(pattern: string): string {
  const index = pattern.search(/[*?]/);
  return index === -1 ? pattern : pattern.slice(0, index);
}

/**
 * Two patterns overlap when something could match both. Exact check for the common cases: equal patterns, one a
 * directory prefix of the other, or sharing a literal prefix before a glob (conservative: refuses when unsure).
 */
export function patternsOverlap(a: string, b: string): boolean {
  const pa = normalizePattern(a);
  const pb = normalizePattern(b);
  if (!pa || !pb) return false;
  if (pa === pb) return true;
  const sample = (p: string) => p.replace(/\*\*\/?/g, "x/").replace(/\*/g, "x").replace(/\?/g, "x").replace(/\/$/, "");
  if (matchesPattern(pa, sample(pb)) || matchesPattern(pb, sample(pa))) return true;
  const la = literalPrefix(pa);
  const lb = literalPrefix(pb);
  // `docs/**` vs `docs/a/**`: one literal prefix contains the other and one side is a recursive glob.
  const dirA = la.endsWith("/") || la === "";
  const dirB = lb.endsWith("/") || lb === "";
  if (dirA && /\*\*/.test(pa) && (lb.startsWith(la) || la === "")) return true;
  if (dirB && /\*\*/.test(pb) && (la.startsWith(lb) || lb === "")) return true;
  return false;
}

export interface OwnershipOverlap {
  playbookId: string;
  playbookName: string;
  pattern: string;
  otherPattern: string;
}

/** Owned paths of `candidate` that clash with another playbook of the same project. reviewPaths may overlap. */
export function detectOwnershipOverlap(candidate: OwnerLike, others: readonly OwnerLike[]): OwnershipOverlap[] {
  const clashes: OwnershipOverlap[] = [];
  for (const other of others) {
    if (other.id === candidate.id || other.projectId !== candidate.projectId) continue;
    for (const mine of candidate.ownedPaths ?? []) {
      for (const theirs of other.ownedPaths ?? []) {
        if (patternsOverlap(mine, theirs)) {
          clashes.push({ playbookId: other.id, playbookName: other.name, pattern: mine, otherPattern: theirs });
        }
      }
    }
  }
  return clashes;
}
