/**
 * Predicts which part of the code a piece of work touches, so parallel sessions can be kept on unrelated areas.
 * Pure and heuristic: paths named in the text first, then a keyword-to-directory map; when nothing is recognised the
 * area is "unknown" and the work runs exclusively (nothing else runs beside it).
 */

export const UNKNOWN_AREA = "unknown";

const ROOT_FILES = /\b(package(?:-lock)?\.json|AGENTS\.md|CLAUDE\.md|IMPLEMENTATION_PLAN\.md|SPEC\.md|Dockerfile|docker-compose\.yml|tsconfig\.json|next\.config\.mjs)\b/g;
const PATH_PATTERN = /\b((?:lib|app|components|tests|docs|scripts|screens)\/[\w\-.()[\]]+(?:\/[\w\-.()[\]]+)*)/g;

/** Words that point at a part of the code when the text names no path. */
export const KEYWORD_AREAS: ReadonlyArray<{ pattern: RegExp; areas: string[] }> = [
  { pattern: /\b(dispatcher|autopilot|intervention polic|policy engine|decision request|finished[- ]work|recovery)\b/i, areas: ["lib/autonomy"] },
  { pattern: /\bplaybooks?\b/i, areas: ["lib/playbooks"] },
  { pattern: /\b(worktrees?|git runtime|git-runtime|branch push)\b/i, areas: ["lib/git-runtime", "lib/git-worktrees"] },
  { pattern: /\b(logging|logger|redact\w*)\b/i, areas: ["lib/logging"] },
  { pattern: /\b(claude (?:session|runtime|process)|one-shot|background jobs?|session reflection)\b/i, areas: ["lib/claude"] },
  { pattern: /\b(scheduler|cron)\b/i, areas: ["lib/scheduler"] },
  { pattern: /\b(oauth|sign-?in|login|authentication)\b/i, areas: ["lib/auth"] },
  { pattern: /\b(admin (?:page|settings)|system settings)\b/i, areas: ["app/(workspace)/admin"] },
  { pattern: /\b(dashboard)\b/i, areas: ["app/(workspace)/dashboard"] },
  { pattern: /\b(project page|project settings)\b/i, areas: ["app/(workspace)/projects"] },
  { pattern: /\b(session page|session runner)\b/i, areas: ["app/(workspace)/projects"] },
  { pattern: /\b(readme|documentation|docs)\b/i, areas: ["docs"] },
  { pattern: /\b(database|schema|migration|data upgrade)\b/i, areas: ["lib/mock-db"] }
];

/** `lib/autonomy/dispatcher.ts` -> `lib/autonomy`; tests and docs keep the file: new test files rarely collide. */
export function areaOfPath(path: string): string {
  const segments = path.replace(/^\.?\//, "").replace(/[.,;:)`'"]+$/, "").split("/").filter(Boolean);
  const root = segments[0];
  if (!root) {
    return UNKNOWN_AREA;
  }
  if (root === "tests" || root === "docs") {
    return segments.join("/").replace(/\.(test\.)?(tsx?|mjs|md)$/, "");
  }
  const depth = root === "app" && segments[1]?.startsWith("(") ? 3 : 2;
  return segments.slice(0, depth).join("/").replace(/\.(tsx?|mjs|md|json)$/, "");
}

/** The areas a text refers to, sorted. [] means nothing recognisable (callers treat that as UNKNOWN_AREA). */
export function predictAreasFromText(...texts: Array<string | undefined>): string[] {
  const found = new Set<string>();
  const joined = texts.filter(Boolean).join("\n");
  for (const match of joined.matchAll(PATH_PATTERN)) {
    found.add(areaOfPath(match[1]));
  }
  for (const match of joined.matchAll(ROOT_FILES)) {
    found.add(match[1]);
  }
  if (found.size === 0) {
    for (const { pattern, areas } of KEYWORD_AREAS) {
      if (pattern.test(joined)) {
        areas.forEach((area) => found.add(area));
      }
    }
  }
  return [...found].sort();
}

/** Like predictAreasFromText, but "unknown" instead of an empty set. */
export function predictAreas(...texts: Array<string | undefined>): string[] {
  const areas = predictAreasFromText(...texts);
  return areas.length ? areas : [UNKNOWN_AREA];
}

export function isExclusive(areas: readonly string[]): boolean {
  return areas.length === 0 || areas.includes(UNKNOWN_AREA);
}

function related(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** The first pair of areas that would collide, or undefined when the two sets are independent. */
export function firstOverlap(a: readonly string[], b: readonly string[]): string | undefined {
  if (isExclusive(a) || isExclusive(b)) {
    return UNKNOWN_AREA;
  }
  for (const left of a) {
    const right = b.find((candidate) => related(left, candidate));
    if (right) {
      return left === right ? left : `${left} / ${right}`;
    }
  }
  return undefined;
}

export function areasOverlap(a: readonly string[], b: readonly string[]): boolean {
  return firstOverlap(a, b) !== undefined;
}
