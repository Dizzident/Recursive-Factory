import { NextResponse } from "next/server";

import { sharedCheckoutInUse } from "@/lib/session-workspace";
import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { checkoutProjectRepositories, getProjectById, hasProjectAccess } from "@/lib/mock-db";
import { ProjectFileError } from "@/lib/project-files";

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
  let checkout;
  try {
    checkout = checkoutProjectRepositories({
      projectId,
      destinationRoot,
      userId: user.id,
      skipRemoteRefresh: sharedCheckoutInUse(projectId)
    });
  } catch (error) {
    if (!destinationRoot || !(error instanceof ProjectFileError)) {
      logRequestError(logger, requestLog, error, { userId: user.id });
      throw error;
    }
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: `destination_${error.code}` });
    return NextResponse.json({ error: "destination_not_usable", error_description: error.message }, { status: 400 });
  }
  if (!checkout) {
    logRequestEnd(logger, requestLog, 500, { userId: user.id, reason: "checkout_failed" });
    return NextResponse.json({ error: "checkout_failed", error_description: "Unable to prepare checkout." }, { status: 500 });
  }

  logRequestEnd(logger, requestLog, 201, { userId: user.id, checkoutPath: checkout.parentRepositoryPath });
  return NextResponse.json(checkout, { status: 201 });
}
