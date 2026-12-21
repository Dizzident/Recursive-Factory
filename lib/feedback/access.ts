import { canAccessPlaybookProject, canManagePlaybooks } from "@/lib/playbooks/access";
import { getInvestigation, getPlaybookRun, getProjectById, getSessionById, hasProjectAccess } from "@/lib/mock-db";
import type { FeedbackSubjectType, User } from "@/lib/types";

export type SubjectAccess = { ok: true; projectId?: string } | { ok: false };

/**
 * Whether the user may see the thing the feedback is about. The project always comes from the stored subject, never
 * from the client. Sessions, plans and investigations need project access; playbook runs additionally need the
 * playbook role (they live on pages only admins and power users can open); a page needs nothing but a signed-in user
 * (an optional project must be one the user can access).
 */
export function resolveFeedbackSubject(user: Pick<User, "id" | "role">, subjectType: FeedbackSubjectType, subjectId: string): SubjectAccess {
  switch (subjectType) {
    case "session":
    case "plan": {
      const session = getSessionById(subjectId);
      return session && (user.role === "admin" || hasProjectAccess(user.id, session.projectId)) ? { ok: true, projectId: session.projectId } : { ok: false };
    }
    case "investigation": {
      const investigation = getInvestigation(subjectId);
      return investigation && (user.role === "admin" || hasProjectAccess(user.id, investigation.projectId)) ? { ok: true, projectId: investigation.projectId } : { ok: false };
    }
    case "playbook_run": {
      const run = getPlaybookRun(subjectId);
      return run && canManagePlaybooks(user) && canAccessPlaybookProject(user, run.projectId) ? { ok: true, projectId: run.projectId } : { ok: false };
    }
    case "page": {
      if (!subjectId) return { ok: false };
      // subjectId of a page is its path; an optional project is encoded by the project routes themselves.
      const projectId = subjectId.match(/^\/projects\/([^/]+)/)?.[1];
      if (projectId && getProjectById(projectId)) {
        return user.role === "admin" || hasProjectAccess(user.id, projectId) ? { ok: true, projectId } : { ok: false };
      }
      return { ok: true };
    }
  }
  return { ok: false };
}
