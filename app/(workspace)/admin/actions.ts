"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireRole } from "@/lib/auth";
import { drainAgentHost, resumeAfterUpdate } from "@/lib/agent-host/update";
import { getLogger } from "@/lib/logging/logger";
import { parseLimitInput } from "@/lib/parallel/limits";
import { deactivateUser, inviteUser, updateSystemSettings, updateUserRole } from "@/lib/mock-db";
import type { UserRole } from "@/lib/types";

const logger = getLogger("action.admin");
const USER_ROLES: readonly UserRole[] = ["admin", "power_user", "standard"];

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isUserRole(value: string): value is UserRole {
  return (USER_ROLES as readonly string[]).includes(value);
}

export async function inviteUserAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/admin#inviteUser" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });

    const email = String(formData.get("email") || "").trim().toLowerCase();
    const role = String(formData.get("role") || "standard");

    if (!isValidEmail(email) || !isUserRole(role)) {
      redirect("/admin?tab=userManagement&modal=inviteUserModal&error=invalid_email");
    }

    inviteUser(email, role);
    setMeta({ invitedRole: role });
    redirect("/admin?tab=userManagement&toast=user_invited");
  });
}

export async function editUserRoleAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/admin#editUserRole" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });

    const userId = String(formData.get("userId") || "");
    const role = String(formData.get("role") || "");
    if (!userId || !isUserRole(role)) {
      redirect("/admin?tab=userManagement&error=invalid_role_update");
    }

    // The operator's access is fixed: the store leaves it as it is.
    if (!updateUserRole(userId, role)) {
      redirect("/admin?tab=userManagement&error=invalid_role_update");
    }
    setMeta({ targetUserId: userId, role });
    redirect("/admin?tab=userManagement&toast=role_updated");
  });
}

export async function deactivateUserAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/admin#deactivateUser" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });

    const userId = String(formData.get("userId") || "");
    if (!userId) {
      redirect("/admin?tab=userManagement&error=invalid_user");
    }

    deactivateUser(userId);
    setMeta({ targetUserId: userId });
    redirect("/admin?tab=userManagement&toast=user_deactivated");
  });
}

export async function saveSettingsAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/admin#saveSettings" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });

    const defaultAiModel = String(formData.get("defaultAiModel") || "").trim();
    const sourceCodeRoot = String(formData.get("sourceCodeRoot") || "").trim();
    const runtimeDataRoot = String(formData.get("runtimeDataRoot") || "").trim();
    const userHomeRoot = String(formData.get("userHomeRoot") || "").trim();
    const schedulerTimezone = String(formData.get("schedulerTimezone") || "").trim();
    const schedulerEnabled = String(formData.get("schedulerEnabled") || "") === "on";
    const claudeAutoUpdateEnabled = String(formData.get("claudeAutoUpdateEnabled") || "") === "on";
    const githubAppSettings = String(formData.get("githubAppSettings") || "").trim();
    const sessionPermissionMode = formData.get("sessionPermissionMode") === "manual" ? "manual" : "auto";
    const sampleRaw = String(formData.get("feedbackSampleRate") ?? "").trim();
    const cooldownRaw = String(formData.get("feedbackCooldownMinutes") ?? "").trim();
    const feedbackSampleRate = sampleRaw === "" ? undefined : Number(sampleRaw);
    const feedbackCooldownMinutes = cooldownRaw === "" ? undefined : Number(cooldownRaw);
    if (
      (feedbackSampleRate !== undefined && !(feedbackSampleRate >= 0 && feedbackSampleRate <= 1)) ||
      (feedbackCooldownMinutes !== undefined && !(Number.isFinite(feedbackCooldownMinutes) && feedbackCooldownMinutes >= 0 && feedbackCooldownMinutes <= 1440))
    ) {
      redirect("/admin?tab=systemSettings&error=invalid_settings");
    }

    // Parallel-session limits: blank keeps the current value; anything else must be a whole number from 1 to 32.
    const limitFields = ["globalMaxParallelSessions", "backgroundJobCap", "planLaneSize"] as const;
    const limits: Partial<Record<(typeof limitFields)[number], number>> = {};
    for (const field of limitFields) {
      const raw = String(formData.get(field) ?? "").trim();
      if (raw === "") {
        continue;
      }
      const parsed = parseLimitInput(raw);
      if (parsed === undefined) {
        redirect("/admin?tab=systemSettings&error=invalid_settings");
      }
      limits[field] = parsed;
    }

    if (!defaultAiModel || !sourceCodeRoot || !runtimeDataRoot || !userHomeRoot || !schedulerTimezone || !githubAppSettings) {
      redirect("/admin?tab=systemSettings&error=invalid_settings");
    }

    updateSystemSettings({
      defaultAiModel,
      storagePath: sourceCodeRoot,
      sourceCodeRoot,
      runtimeDataRoot,
      userHomeRoot,
      schedulerTimezone,
      schedulerEnabled,
      claudeAutoUpdateEnabled,
      sessionPermissionMode,
      githubAppSettings,
      feedbackSampleRate,
      feedbackCooldownMinutes,
      ...limits
    });
    redirect("/admin?tab=systemSettings&toast=settings_saved");
  });
}

/**
 * "Update agent host", step 1: the host stops taking new work and pauses every conversation at a turn boundary. The
 * operator then replaces the host (scripts/deploy-agent-host.sh does all steps); the app resumes the conversations
 * once the new host is up. Admin only.
 */
export async function drainAgentHostAction() {
  await runLoggedAction(logger, { route: "/admin#drainAgentHost" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });
    try {
      const summary = await drainAgentHost();
      setMeta({ paused: summary.paused.length, failed: summary.failed.length });
      redirect(`/admin?tab=systemSettings&toast=agent_host_drained&paused=${summary.paused.length}&failed=${summary.failed.length}`);
    } catch (error) {
      if (error && typeof error === "object" && "digest" in error) {
        throw error;
      }
      setMeta({ error: error instanceof Error ? error.message : "drain failed" });
      redirect("/admin?tab=systemSettings&error=agent_host_unreachable");
    }
  });
}

/** After the host was replaced (or to cancel a drain): resume the conversations the drain paused. Admin only. */
export async function resumeAgentHostAction() {
  await runLoggedAction(logger, { route: "/admin#resumeAgentHost" }, async (_log, setMeta) => {
    const actor = await requireRole(["admin"]);
    setMeta({ userId: actor.id });
    try {
      const result = await resumeAfterUpdate();
      setMeta({ resumed: result.resumed.length, failed: result.resumeFailed.length });
      redirect(`/admin?tab=systemSettings&toast=agent_host_resumed&resumed=${result.resumed.length}&failed=${result.resumeFailed.length}`);
    } catch (error) {
      if (error && typeof error === "object" && "digest" in error) {
        throw error;
      }
      setMeta({ error: error instanceof Error ? error.message : "resume failed" });
      redirect("/admin?tab=systemSettings&error=agent_host_unreachable");
    }
  });
}
