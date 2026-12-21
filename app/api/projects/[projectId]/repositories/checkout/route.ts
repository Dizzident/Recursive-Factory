import { NextResponse } from "next/server";

import { hasLiveRuntimeForProject } from "@/lib/claude/runtime-session-service";
import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { checkoutProjectRepositories, getProjectById, hasProjectAccess } from "@/lib/mock-db";

interface CheckoutBody {
  destinationRoot?: unknown;
}
const logger = getLogger("api.projects.repositories.checkout");

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, { route: "/api/projects/[projectId]/repositories/checkout", method: "POST", projectId });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  if (!hasProjectAccess(user.id, projectId)) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id });
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  const project = getProjectById(projectId);
  if (!project) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id });
    return NextResponse.json({ error: "not_found", error_description: "Project not found." }, { status: 404 });
  }

  let body: CheckoutBody = {};
  try {
    body = (await request.json()) as CheckoutBody;
  } catch {
    // Optional JSON body.
  }

  const destinationRoot = typeof body.destinationRoot === "string" ? body.destinationRoot.trim() : undefined;
  const checkout = checkoutProjectRepositories({
    projectId,
    destinationRoot,
    userId: user.id,
    skipRemoteRefresh: hasLiveRuntimeForProject(projectId)
  });
  if (!checkout) {
    logRequestEnd(logger, requestLog, 500, { userId: user.id, reason: "checkout_failed" });
    return NextResponse.json({ error: "checkout_failed", error_description: "Unable to prepare checkout." }, { status: 500 });
  }

  logRequestEnd(logger, requestLog, 201, { userId: user.id, checkoutPath: checkout.parentRepositoryPath });
  return NextResponse.json(checkout, { status: 201 });
}
