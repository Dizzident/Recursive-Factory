/**
 * Which rows a list, count or live stream may return to the signed-in user. A scope is built on the server from that
 * user alone, never from a URL, cursor, search value or other client input. It is an extra filter inside the query: the
 * page's, action's or route's own access check stays the gate (docs/architecture/conventions.md).
 */
import { attentionScopeForUser, listProjectsForUser } from "@/lib/mock-db";
import type { User } from "@/lib/types";

export interface ListScope {
  /** Projects whose rows may be returned. `null` means every project; an empty list means none. */
  readonly projectIds: readonly string[] | null;
  /** The user's memberships: what `membersOnly` items need, and all a pipeline project filter may narrow to. */
  readonly memberProjectIds: readonly string[];
}

type ScopeUser = Pick<User, "id" | "role">;

function memberships(user: ScopeUser): string[] {
  return listProjectsForUser(user.id).map((project) => project.id);
}

/** Screens gated by `requireProjectAccess` or membership: administrators get no more than anyone else. */
export function memberScope(user: ScopeUser): ListScope {
  const member = memberships(user);
  return { projectIds: member, memberProjectIds: member };
}

/** Matches `canAccessPlaybookProject`: administrators see every project, others their own. */
export function adminOrMemberScope(user: ScopeUser): ListScope {
  const member = memberships(user);
  return { projectIds: user.role === "admin" ? null : member, memberProjectIds: member };
}

/** Playbook history and proposals: administrators and power users only, as their pages require. */
export function managerScope(user: ScopeUser): ListScope {
  const member = memberships(user);
  return { projectIds: user.role === "admin" ? null : user.role === "power_user" ? member : [], memberProjectIds: member };
}

/** The improvement pipeline: administrators and power users see every project's tasks, plain users none. */
export function pipelineScope(user: ScopeUser): ListScope {
  const all = user.role === "admin" || user.role === "power_user";
  return { projectIds: all ? null : [], memberProjectIds: memberships(user) };
}

/** Lists only administrators may see (feedback). */
export function adminScope(user: ScopeUser): ListScope {
  return { projectIds: user.role === "admin" ? null : [], memberProjectIds: memberships(user) };
}

/** Attention items: the rule lives with the query (lib/mock-db.ts) because the layout's open count uses it too. */
export function attentionScope(user: Pick<User, "id">): ListScope {
  return attentionScopeForUser(user.id);
}
