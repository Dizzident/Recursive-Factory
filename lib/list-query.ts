/**
 * Filters, page size and cursors of list screens and list APIs. Everything here comes from the client and is validated:
 * unknown values are dropped. Nothing here decides who may see a row (lib/list-scope.ts and each page's own check do).
 */

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 100;
export const MAX_SEARCH_CHARS = 100;
const MAX_VALUE_CHARS = 100;
const MAX_CURSOR_CHARS = 600;

export interface ListFilters {
  status?: string;
  projectId?: string;
  type?: string;
  agentId?: string;
  rating?: string;
  /** First and last day (YYYY-MM-DD, UTC) of the created time. */
  from?: string;
  to?: string;
  q?: string;
}

export interface PageRequest {
  limit?: number;
  cursor?: string;
}

export interface Page<T> {
  items: T[];
  nextCursor?: string;
  prevCursor?: string;
}

interface ListSpec {
  statuses?: readonly string[];
  types?: readonly string[] | RegExp;
  ratings?: readonly string[];
}

export const LIST_SPECS = {
  tasks: { statuses: ["queued", "testing", "approved", "deployed", "rejected"], types: ["scaffolding_update", "application_update", "playbook_update", "documentation_update"] },
  sessions: { statuses: ["pending_input", "refining", "approved", "executing", "completed", "failed", "closed"], types: ["user_driven", "self_reflective", "improvement", "security", "bug_fix"] },
  audit: { types: ["automatic", "decision_requested", "decision_answered", "blocked", "recorded"] },
  playbookRuns: { statuses: ["queued", "running", "completed", "failed", "stopped_budget", "stopped_timeout"], types: ["schedule", "manual", "event"] },
  workflowRuns: { statuses: ["running", "waiting", "completed", "failed", "cancelled"], types: /^[a-z0-9-]{1,60}$/ },
  thread: { types: ["step", "note", "handback", "report"] },
  ownersChat: {},
  attention: { statuses: ["open", "acknowledged", "dismissed", "answered"], types: ["info", "warning", "critical"] },
  investigations: { statuses: ["running", "completed", "failed"], types: ["parent_repo", "all_services"] },
  feedback: { statuses: ["new", "triaged", "resolved"], types: ["session", "playbook_run", "investigation", "plan", "page"], ratings: ["good", "bad"] },
  plain: {}
} satisfies Record<string, ListSpec>;

export type ListKind = keyof typeof LIST_SPECS;

export type SearchParamsSource = URLSearchParams | Record<string, string | string[] | undefined>;

function read(source: SearchParamsSource, name: string): string | undefined {
  const value = source instanceof URLSearchParams ? source.get(name) : source[name];
  const single = Array.isArray(value) ? value[0] : value;
  return typeof single === "string" && single.trim() !== "" ? single.trim() : undefined;
}

function isDay(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);
}

/** The day after `day`, for an inclusive "to" filter. */
export function nextDay(day: string): string {
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60 * 1000).toISOString();
  // After year 9999 the text starts with "+", which sorts before every date: "~" sorts after them.
  return next.startsWith("+") ? "~" : next.slice(0, 10);
}

/** Filters and page of one list. `prefix` lets several lists share a page's URL ("att_status"). */
export function parseListParams(kind: ListKind, source: SearchParamsSource, prefix = ""): { filters: ListFilters; page: PageRequest } {
  const spec: ListSpec = LIST_SPECS[kind];
  const get = (name: string) => read(source, `${prefix}${name}`);
  const filters: ListFilters = {};
  const status = get("status");
  if (status && spec.statuses?.includes(status)) filters.status = status;
  const type = get("type");
  if (type && (spec.types instanceof RegExp ? spec.types.test(type) : spec.types?.includes(type))) filters.type = type;
  const rating = get("rating");
  if (rating && spec.ratings?.includes(rating)) filters.rating = rating;
  for (const name of ["projectId", "agentId"] as const) {
    const value = get(name);
    if (value && value !== "all" && value.length <= MAX_VALUE_CHARS) filters[name] = value;
  }
  for (const name of ["from", "to"] as const) {
    const value = get(name);
    if (value && isDay(value)) filters[name] = value;
  }
  const q = get("q");
  if (q) filters.q = q.slice(0, MAX_SEARCH_CHARS);

  const page: PageRequest = {};
  const limit = Number(get("limit"));
  if (Number.isInteger(limit) && limit > 0) page.limit = Math.min(limit, MAX_PAGE_SIZE);
  const cursor = get("cursor");
  if (cursor) page.cursor = cursor;
  return { filters, page };
}

export function pageSize(limit: number | undefined): number {
  return limit !== undefined && Number.isInteger(limit) && limit > 0 ? Math.min(limit, MAX_PAGE_SIZE) : DEFAULT_PAGE_SIZE;
}

/** Names of the filters in use, safe to log. Values (above all the search text) are never logged. */
export function filterNames(filters: ListFilters): string[] {
  return (["status", "projectId", "type", "agentId", "rating", "from", "to", "q"] as const).filter((name) => filters[name] !== undefined);
}

/** A link that keeps the filters, the page size and any `extra` parameters. Without a cursor it is the first page. */
export function listHref(path: string, filters: ListFilters, options: { prefix?: string; cursor?: string; limit?: number; extra?: Record<string, string | undefined> } = {}): string {
  const { prefix = "", cursor, limit, extra = {} } = options;
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(extra)) {
    if (value !== undefined) query.set(name, value);
  }
  for (const [name, value] of Object.entries(filters)) {
    if (value !== undefined) query.set(`${prefix}${name}`, value);
  }
  if (limit !== undefined) query.set(`${prefix}limit`, String(limit));
  if (cursor !== undefined) query.set(`${prefix}cursor`, cursor);
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

/** `%`, `_` and `\` in a search are ordinary characters (used with `ESCAPE '\'`). */
export function likePattern(search: string): string {
  return `%${search.slice(0, MAX_SEARCH_CHARS).replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

/** A position in a list: the direction to read and the sort values of one row. It carries nothing else. */
export interface Cursor {
  back: boolean;
  segment: number;
  keys: Array<string | number>;
}

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify([cursor.back ? "p" : "n", cursor.segment, ...cursor.keys])).toString("base64url");
}

/** Undefined (the first page) for anything that is not exactly the expected shape. */
export function decodeCursor(text: string | undefined, shapes: ReadonlyArray<ReadonlyArray<"s" | "n">>): Cursor | undefined {
  if (!text || text.length > MAX_CURSOR_CHARS) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const [direction, segment, ...keys] = parsed as unknown[];
  if (direction !== "n" && direction !== "p") return undefined;
  const shape = typeof segment === "number" ? shapes[segment] : undefined;
  if (!shape || keys.length !== shape.length) return undefined;
  const valid = keys.every((key, index) => (shape[index] === "n" ? typeof key === "number" && Number.isFinite(key) : typeof key === "string" && key.length <= 200));
  return valid ? { back: direction === "p", segment: segment as number, keys: keys as Array<string | number> } : undefined;
}
