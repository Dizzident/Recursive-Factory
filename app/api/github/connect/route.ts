import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubConnectStart } from "@/lib/github";
import { listGithubOrganizationsForUser } from "@/lib/mock-db";

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let nextPath = "/projects?modal=createProjectModal";
  try {
    const body = (await request.json()) as { nextPath?: unknown };
    if (typeof body.nextPath === "string" && body.nextPath.trim()) {
      nextPath = body.nextPath.trim();
    }
  } catch {
    // Optional JSON body.
  }

  const start = createGithubConnectStart({
    userId: user.id,
    nextPath
  });
  if (!start.ok) {
    return NextResponse.json(
      {
        error: start.error,
        error_description: start.errorDescription
      },
      { status: 500 }
    );
  }

  return NextResponse.json({ authorizeUrl: start.authorizeUrl });
}

export async function GET() {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  return NextResponse.json({
    organizations: listGithubOrganizationsForUser(user.id)
  });
}
