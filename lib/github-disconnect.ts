/**
 * A user disconnecting one of their own GitHub accounts. The token is revoked at GitHub first and the stored connection
 * goes only when that succeeded. Removing it without revoking is possible only after a failed attempt, and is audited.
 * Callers pass the signed-in user's id; nothing here returns or logs a token.
 */
import { revokeGithubToken } from "@/lib/github";
import { getLogger } from "@/lib/logging/logger";
import {
  appendAutopilotAudit,
  deleteGithubConnection,
  getGithubAuthorization,
  isGithubTokenUsedElsewhere,
  listGithubConnectionsForUser,
  markGithubRevokeFailed
} from "@/lib/mock-db";

const logger = getLogger("github.disconnect");

export type GithubDisconnectResult = "disconnected" | "removed_shared" | "removed_unrevoked" | "revoke_failed" | "changed" | "not_allowed" | "not_found";

const find = (userId: string, githubOrg: string) => listGithubConnectionsForUser(userId).find((entry) => entry.githubOrg === githubOrg);

export async function disconnectGithubAccount(userId: string, githubOrg: string): Promise<GithubDisconnectResult> {
  if (!find(userId, githubOrg)) return "not_found";
  const token = getGithubAuthorization(userId, githubOrg)?.accessToken;
  // Nothing is awaited between this check and the removal, so two connections sharing a token cannot both skip the revoke.
  if (token && isGithubTokenUsedElsewhere(userId, githubOrg, token)) {
    deleteGithubConnection(userId, githubOrg);
    logger.info("connection removed; its token is still used by another connection", { userId, githubOrg });
    return "removed_shared";
  }
  const revoked = token ? await revokeGithubToken(token) : ({ ok: false, reason: "unreadable" } as const);
  // Connected again, or removed, while GitHub was answering: the outcome is about the old token, so the record now
  // there is neither removed nor marked.
  if (!find(userId, githubOrg) || getGithubAuthorization(userId, githubOrg)?.accessToken !== token) return "changed";
  if (!revoked.ok) {
    markGithubRevokeFailed(userId, githubOrg);
    logger.warn("token not revoked; the connection is kept", { userId, githubOrg, reason: revoked.reason });
    return "revoke_failed";
  }
  deleteGithubConnection(userId, githubOrg);
  logger.info("connection disconnected", { userId, githubOrg, alreadyInvalid: revoked.alreadyInvalid });
  return "disconnected";
}

export function removeGithubAccountWithoutRevoking(userId: string, githubOrg: string): GithubDisconnectResult {
  const connection = find(userId, githubOrg);
  if (!connection) return "not_found";
  if (!connection.revokeFailed) return "not_allowed";
  appendAutopilotAudit({
    // A connection belongs to a user, not to a project.
    projectId: "",
    actor: userId,
    ruleId: "github.remove_without_revoke",
    kind: "recorded",
    summary: `Removed the GitHub connection "${githubOrg}" without revoking its token.`,
    outcome: "removed; the token may still work at GitHub",
    refs: { userId, githubOrg }
  });
  deleteGithubConnection(userId, githubOrg);
  logger.warn("connection removed without revoking its token", { userId, githubOrg });
  return "removed_unrevoked";
}
