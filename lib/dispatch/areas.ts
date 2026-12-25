/**
 * Predicts which part of the code a piece of work touches, so parallel sessions can be kept on unrelated areas.
 * Pure and heuristic: paths named in the text first, then a keyword-to-directory map; when nothing is recognised the
 * area is "unknown".
 *
 * Shared documents (AGENTS.md, IMPLEMENTATION_PLAN.md, ...) are named by almost every task, if only as "read this first"
 * or "tick the plan", so counting them as an area made every batch wait for every other one (parallelism of one). They
 * are recorded as `shared:<file>` areas that never collide; when two sessions really edit the same lines, the
 * integration step hands the second one back to resolve it. An "unknown" batch only waits for another unknown batch.
 *
 * Documentation under `docs/` is treated the same way: five planned sessions once waited behind one session only because
 * each also updated `docs/architecture/flows.md` or `docs/security/threat-model.md` (2026-12-22). Concurrent edits are
 * resolved at integration, and the document's owner reviews the result.
 *
 * The exception reverses that for a few files whose concurrent edits kept being redone: the threat model, the decision
 * records with their index (numbered entries) and each owner's `builder-instructions.md` (the instruction gate accepts
 * one change at a time). A plan that lists one as a file to change gets a `serial:` area beside the ordinary one. An
 * instruction file's sessions run one at a time; the threat model's and the decision records' take up to three sessions
 * at once (`SHAREABLE_AREAS`), because nearly every plan adds a gap or a record and one at a time left a single session
 * running (docs/decisions/0049). Only listed files count, never a mention in the text (docs/decisions/0037).
 *
 * A plan that lists the whole `tests/` folder says only that it adds or changes some tests; as one area it collided with
 * every session that names any test file. Named test files still collide.
 */

export const UNKNOWN_AREA = "unknown";
export const SHARED_AREA_PREFIX = "shared:";
export const SERIAL_AREA_PREFIX = "serial:";

/** The `serial:` area of a file a plan changes, if it is one whose sessions run one at a time. */
function serialAreaOf(path: string): string | undefined {
  if (path === "docs/security/threat-model.md") return `${SERIAL_AREA_PREFIX}${path}`;
  if (path === "docs/decisions" || path.startsWith("docs/decisions/")) return `${SERIAL_AREA_PREFIX}docs/decisions`;
  if (path === "builder-instructions.md" || path.endsWith("/builder-instructions.md")) return `${SERIAL_AREA_PREFIX}${path}`;
  return undefined;
}

const SHARED_DOCUMENTS = new Set(["AGENTS.md", "CLAUDE.md", "IMPLEMENTATION_PLAN.md", "SPEC.md"]);

function isShared(area: string): boolean {
  return area.startsWith(SHARED_AREA_PREFIX);
}

const ROOT_FILES = /\b(package(?:-lock)?\.json|AGENTS\.md|CLAUDE\.md|IMPLEMENTATION_PLAN\.md|SPEC\.md|Dockerfile|docker-compose\.yml|tsconfig\.json|next\.config\.mjs)\b/g;
const PATH_PATTERN = /\b((?:lib|app|components|tests|docs|scripts|screens)\/[\w\-.()[\]]+(?:\/[\w\-.()[\]]+)*)/g;

/** Words that point at a part of the code when the text names no path. */
export const KEYWORD_AREAS: ReadonlyArray<{ pattern: RegExp; areas: string[] }> = [
  { pattern: /\b(dispatcher|autopilot|intervention polic|policy engine|decision request|finished[- ]work|recovery)\b/i, areas: ["lib/autonomy"] },
  { pattern: /\bplaybooks?\b/i, areas: ["lib/playbooks"] },
  { pattern: /\b(worktrees?|git runtime|git-runtime|git network|git-network|branch push)\b/i, areas: ["lib/git-runtime", "lib/git-worktrees", "lib/git-network"] },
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

/**
 * `lib/autonomy/dispatcher.ts` -> `lib/autonomy/dispatcher`: library code, tests and docs keep the file, so two sessions
 * that change different files of one directory run side by side (the integration step runs the type check and tests after
 * each merge and hands back what breaks). A directory (`lib/claude/`) stays a directory and collides with every file in
 * it. Pages keep three levels (`app/(workspace)/projects`).
 */
export function areaOfPath(path: string): string {
  const segments = path.replace(/^\.?\//, "").replace(/[.,;:)`'"]+$/, "").split("/").filter(Boolean);
  const root = segments[0];
  if (!root) {
    return UNKNOWN_AREA;
  }
  if (root === "tests" || root === "docs" || root === "lib") {
    return segments.join("/").replace(/\.(test\.)?(tsx?|mjs|md)$/, "");
  }
  // The upgrade runner repeats the schema version and steps of lib/mock-db.ts: work on either is work on both.
  if (segments.join("/") === "scripts/run-data-upgrades.mjs") {
    return "lib/mock-db";
  }
  // Page groups and API routes go one level deeper: every API route under one `app/api` area kept unrelated routes apart
  // (2026-12-22: app/api/claude/stream and app/api/projects collided).
  const depth = root === "app" && (segments[1]?.startsWith("(") || segments[1] === "api") ? 3 : 2;
  return segments.slice(0, depth).join("/").replace(/\.(tsx?|mjs|md|json)$/, "");
}

/** The areas a text refers to, sorted. [] means nothing recognisable (callers treat that as UNKNOWN_AREA). */
export function predictAreasFromText(...texts: Array<string | undefined>): string[] {
  const found = new Set<string>();
  const joined = texts.filter(Boolean).join("\n");
  for (const match of joined.matchAll(PATH_PATTERN)) {
    found.add(areaOfPath(match[1]));
  }
  const shared = new Set<string>();
  for (const match of joined.matchAll(ROOT_FILES)) {
    if (SHARED_DOCUMENTS.has(match[1])) {
      shared.add(`${SHARED_AREA_PREFIX}${match[1]}`);
    } else {
      found.add(match[1]);
    }
  }
  if (found.size === 0) {
    for (const { pattern, areas } of KEYWORD_AREAS) {
      if (pattern.test(joined)) {
        areas.forEach((area) => found.add(area));
      }
    }
  }
  // A task that only names shared documents (e.g. new guidance in AGENTS.md) is still a known, non-colliding area.
  if (found.size === 0) {
    shared.forEach((area) => found.add(area));
  }
  return [...found].sort();
}

/**
 * Areas from the files a plan says it will change (the planner's `changedPaths`). Unlike reading the plan's text, a file it
 * only reads or mentions ("leave docs/security alone", "reuse the helper in lib/mock-db.ts") does not count.
 */
export function areasFromPaths(paths: readonly string[]): string[] {
  const found = new Set<string>();
  for (const raw of paths) {
    const path = raw.replace(/^\.?\//, "").replace(/\/+$/, "");
    if (!path) continue;
    const serial = serialAreaOf(path);
    if (serial) found.add(serial);
    if (!path.includes("/")) {
      found.add(SHARED_DOCUMENTS.has(path) ? `${SHARED_AREA_PREFIX}${path}` : path);
      continue;
    }
    found.add(areaOfPath(path));
  }
  return [...found].sort();
}

/** The "Files it will change:" list of a formatted plan (lib/claude/session-plan.ts formatPlanText), or []. */
export function changedPathsFromPlanText(planText: string | undefined): string[] {
  const match = (planText ?? "").match(/(?:^|\n)Files it will change:\n((?:- [^\n]+\n?)+)/);
  return match ? match[1].split("\n").map((line) => line.replace(/^- /, "").trim()).filter(Boolean) : [];
}

/** Like predictAreasFromText, but "unknown" instead of an empty set. */
export function predictAreas(...texts: Array<string | undefined>): string[] {
  const areas = predictAreasFromText(...texts);
  return areas.length ? areas : [UNKNOWN_AREA];
}

export function isExclusive(areas: readonly string[]): boolean {
  return areas.length === 0 || areas.includes(UNKNOWN_AREA);
}

function isDocumentation(area: string): boolean {
  return area === "docs" || area.startsWith("docs/");
}

function codeAreas(areas: readonly string[]): string[] {
  return areas.filter((area) => !isShared(area) && !isDocumentation(area) && area !== "tests");
}

function related(a: string, b: string): boolean {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Large files that sessions mostly extend in different places (new functions, new fields), and how many sessions may
 * change each one at the same time; one more waits. Every other area still takes one session at a time. When two
 * sessions' edits do meet, the integration branch hands the conflict back to the later session, and it catches two
 * equal data-schema bumps that git merges without a conflict (`lib/integration.ts`). Before this, one plan naming
 * `lib/mock-db.ts` kept six other batches waiting (2026-12-22).
 */
export const SHAREABLE_AREAS: ReadonlyMap<string, number> = new Map([
  ["lib/mock-db", 2],
  ["lib/types", 2],
  // Mostly new entries at the end; integration hands back a doubled number or a conflict (docs/decisions/0049).
  [`${SERIAL_AREA_PREFIX}docs/security/threat-model.md`, 3],
  [`${SERIAL_AREA_PREFIX}docs/decisions`, 3]
]);

/** How many code areas one batch or one plan may cover (docs/ and tests/ do not count). */
export const MAX_BATCH_AREAS = 10;

/** The areas the batch cap counts: code only, without docs, tests, shared documents, `serial:` marks or "unknown". */
export function cappedAreas(areas: readonly string[]): string[] {
  return codeAreas(areas).filter((area) => area !== UNKNOWN_AREA && !area.startsWith(SERIAL_AREA_PREFIX) && !area.startsWith("tests/"));
}

/**
 * Whether two pieces of work are about the same part of the code, so one batch makes sense. Code areas decide; only
 * when neither side names any (documentation or test work) do their docs/ and tests/ areas.
 */
export function sharesArea(a: readonly string[], b: readonly string[]): boolean {
  let [left, right] = [cappedAreas(a), cappedAreas(b)];
  if (!left.length && !right.length) {
    [left, right] = [a, b].map((areas) => areas.filter((area) => area !== UNKNOWN_AREA && !isShared(area) && !area.startsWith(SERIAL_AREA_PREFIX)));
  }
  return left.some((area) => right.some((other) => related(area, other)));
}

/** The first pair of areas that would collide, or undefined when the two sets are independent. */
export function firstOverlap(a: readonly string[], b: readonly string[], options: { sharing?: boolean } = {}): string | undefined {
  // Two batches whose areas are both unknown might touch the same code; one unknown batch beside a known one runs.
  if (isExclusive(a) && isExclusive(b)) {
    return UNKNOWN_AREA;
  }
  const left = codeAreas(a).filter((area) => area !== UNKNOWN_AREA);
  const rightAreas = codeAreas(b).filter((area) => area !== UNKNOWN_AREA);
  for (const area of left) {
    // Only the same shareable file on both sides is shared; a directory around it (`lib`) still collides.
    const right = rightAreas.find((candidate) => related(area, candidate) && !(options.sharing && area === candidate && SHAREABLE_AREAS.has(area)));
    if (right) {
      // Named to a person by the path itself.
      const [mine, theirs] = [area, right].map((name) => name.replace(SERIAL_AREA_PREFIX, ""));
      return mine === theirs ? mine : `${mine} / ${theirs}`;
    }
  }
  return undefined;
}

/**
 * What keeps `areas` from running beside all of `others` at once: the index of the other set and the area. That is an
 * ordinary overlap with one of them, or a shareable area (`SHAREABLE_AREAS`) that as many of them already change as
 * its limit allows. Undefined when it can run beside all of them.
 */
export function firstConflict(areas: readonly string[], others: ReadonlyArray<readonly string[]>): { index: number; overlap: string } | undefined {
  const holders = new Map<string, number>();
  const mine = codeAreas(areas);
  for (const [index, other] of others.entries()) {
    const overlap = firstOverlap(areas, other, { sharing: true });
    if (overlap) {
      return { index, overlap };
    }
    const theirs = codeAreas(other);
    for (const area of mine.filter((candidate) => SHAREABLE_AREAS.has(candidate) && theirs.includes(candidate))) {
      const count = (holders.get(area) ?? 0) + 1;
      holders.set(area, count);
      if (count >= SHAREABLE_AREAS.get(area)!) {
        return { index, overlap: area };
      }
    }
  }
  return undefined;
}

export function areasOverlap(a: readonly string[], b: readonly string[]): boolean {
  return firstOverlap(a, b) !== undefined;
}
