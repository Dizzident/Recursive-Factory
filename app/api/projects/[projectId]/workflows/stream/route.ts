import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { filterNames, parseListParams } from "@/lib/list-query";
import { adminOrMemberScope } from "@/lib/list-scope";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { getProjectById, getWorkflowChangeCounter, listUsers } from "@/lib/mock-db";
import { canAccessPlaybookProject } from "@/lib/playbooks/access";
import { workflowSnapshot } from "@/lib/workflows/view/snapshot";

const logger = getLogger("api.projects.workflows.stream");

const POLL_MS = 1000;
const KEEPALIVE_TICKS = 20;
/** The browser reconnects by itself. Access is checked on connect and again before every push. */
const MAX_LIFE_MS = 5 * 60_000;

/** Server-sent events: a snapshot now, and again whenever a run or a step of the project changes. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, { route: "/api/projects/[projectId]/workflows/stream", method: "GET", projectId });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  if (!getProjectById(projectId) || !canAccessPlaybookProject(user, projectId)) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id });
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }

  // Filters only narrow what the live view shows; the scope comes from the signed-in user.
  const { filters } = parseListParams("workflowRuns", new URL(request.url).searchParams);
  if (filterNames(filters).length) logger.info("workflow stream filtered", { requestId: requestLog.requestId, userId: user.id, projectId, filters: filterNames(filters) });

  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const startedAt = Date.now();
      let sent = -1;
      let quiet = 0;
      const close = () => {
        if (!timer) return;
        clearInterval(timer);
        timer = undefined;
        logRequestEnd(logger, requestLog, 200, { userId: user.id });
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      };
      const push = () => {
        try {
          if (Date.now() - startedAt > MAX_LIFE_MS) return close();
          // A removed member, a deactivated account, a changed role or a deleted project ends the stream before anything more is sent.
          const current = listUsers().find((entry) => entry.id === user.id);
          if (!current?.active || !getProjectById(projectId) || !canAccessPlaybookProject(current, projectId)) return close();
          if (getWorkflowChangeCounter(projectId) !== sent) {
            const snapshot = workflowSnapshot(projectId, adminOrMemberScope(current), filters);
            sent = snapshot.version;
            quiet = 0;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(snapshot)}\n\n`));
          } else if (++quiet >= KEEPALIVE_TICKS) {
            quiet = 0;
            controller.enqueue(encoder.encode(": keepalive\n\n"));
          }
        } catch (error) {
          logger.warn("workflow stream failed", { projectId, error: serializeError(error) });
          close();
        }
      };
      timer = setInterval(push, POLL_MS);
      request.signal.addEventListener("abort", close);
      push();
    },
    cancel() {
      if (timer) clearInterval(timer);
      timer = undefined;
    }
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" } });
}
