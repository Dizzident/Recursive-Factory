"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireRole } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { getImprovementTask, updateImprovementTaskStatus } from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";

const logger = getLogger("action.improvement-pipeline");
const TASK_STATUSES: readonly ImprovementTask["status"][] = ["queued", "testing", "approved", "deployed", "rejected"];

function isTaskStatus(value: string): value is ImprovementTask["status"] {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

export async function updateTaskStatusAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/improvement-pipeline#updateTaskStatus" }, async (_log, setMeta) => {
    const actor = await requireRole(["power_user", "admin"]);
    setMeta({ userId: actor.id });

    const taskId = String(formData.get("taskId") || "");
    const status = String(formData.get("status") || "");

    if (!taskId || !getImprovementTask(taskId) || !isTaskStatus(status)) {
      redirect("/improvement-pipeline?error=invalid_update");
    }

    updateImprovementTaskStatus(taskId, status);
    setMeta({ taskId, status });
    redirect(`/improvement-pipeline?taskId=${encodeURIComponent(taskId)}&filter=all&toast=task_updated`);
  });
}
