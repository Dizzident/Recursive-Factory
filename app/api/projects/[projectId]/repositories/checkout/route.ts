import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { checkoutProjectRepositories, getProjectById, hasProjectAccess } from "@/lib/mock-db";

interface CheckoutBody {
  destinationRoot?: unknown;
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  if (!hasProjectAccess(user.id, projectId)) {
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  const project = getProjectById(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found", error_description: "Project not found." }, { status: 404 });
  }

  let body: CheckoutBody = {};
  try {
    body = (await request.json()) as CheckoutBody;
  } catch {
    // Optional JSON body.
  }

  const destinationRoot = typeof body.destinationRoot === "string" ? body.destinationRoot.trim() : undefined;
  const checkout = checkoutProjectRepositories({ projectId, destinationRoot, userId: user.id });
  if (!checkout) {
    return NextResponse.json({ error: "checkout_failed", error_description: "Unable to prepare checkout." }, { status: 500 });
  }

  return NextResponse.json(checkout, { status: 201 });
}
