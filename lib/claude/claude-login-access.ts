import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import type { RequestLogContext } from "@/lib/logging/request-log";
import { logRequestEnd } from "@/lib/logging/request-log";
import type { AppLogger } from "@/lib/logging/logger";
import { getProjectById, hasProjectAccess } from "@/lib/mock-db";
import type { User } from "@/lib/types";

export function canManageProjectClaudeLogin(user: User): boolean {
  return user.role === "admin" || user.role === "power_user";
}

export async function requireClaudeLoginApiAccess(input: {
  logger: AppLogger;
  requestLog: RequestLogContext;
  projectId: string;
}): Promise<{ user: User } | { response: NextResponse }> {
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(input.logger, input.requestLog, 401);
    return {
      response: NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 })
    };
  }

  if (!hasProjectAccess(user.id, input.projectId)) {
    logRequestEnd(input.logger, input.requestLog, 403, { userId: user.id });
    return {
      response: NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 })
    };
  }

  if (!getProjectById(input.projectId)) {
    logRequestEnd(input.logger, input.requestLog, 404, { userId: user.id });
    return {
      response: NextResponse.json({ error: "not_found", error_description: "Project not found." }, { status: 404 })
    };
  }

  if (!canManageProjectClaudeLogin(user)) {
    logRequestEnd(input.logger, input.requestLog, 403, { userId: user.id, requiredRole: "admin|power_user" });
    return {
      response: NextResponse.json(
        { error: "forbidden", error_description: "Admin or power user role is required for Claude login." },
        { status: 403 }
      )
    };
  }

  return { user };
}
