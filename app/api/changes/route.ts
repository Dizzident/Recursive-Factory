import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import { readChangeVersion } from "@/lib/mock-db";

const logger = getLogger("api.changes");
const NO_STORE = { "cache-control": "no-store" };

/**
 * The change counters an open page polls (components/live-refresh.tsx). Read only, numbers only. It takes no input from
 * the client: the scope is built from the signed-in user alone.
 */
export async function GET() {
  const requestLog = logRequestStart(logger, { route: "/api/changes", method: "GET" });
  try {
    const user = await getSessionUser();
    if (!user) {
      logRequestEnd(logger, requestLog, 401);
      return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: NO_STORE });
    }
    const version = readChangeVersion(user.id);
    logRequestEnd(logger, requestLog, 200, { userId: user.id });
    return NextResponse.json(version, { headers: NO_STORE });
  } catch (error) {
    logRequestError(logger, requestLog, error);
    return NextResponse.json({ error: "internal_error" }, { status: 500, headers: NO_STORE });
  }
}
