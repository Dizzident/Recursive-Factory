import type { AppLogger, LogMeta } from "@/lib/logging/logger";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import type { RequestLogContext } from "@/lib/logging/request-log";

/**
 * Next.js implements redirect()/notFound() by throwing errors with a digest.
 * Returns the HTTP status (and redirect path, without query) for those, or undefined for real errors.
 */
export function controlFlowOutcome(error: unknown): { status: number; redirectTo?: string } | undefined {
  const digest = error && typeof error === "object" ? (error as { digest?: unknown }).digest : undefined;
  if (typeof digest !== "string") {
    return undefined;
  }
  if (digest.startsWith("NEXT_REDIRECT")) {
    // Format: NEXT_REDIRECT;<type>;<url>;<status>;
    const [, , target = "", status = ""] = digest.split(";");
    return { status: Number(status) || 303, redirectTo: target.split("?")[0] };
  }
  const httpFallback = digest.match(/^NEXT_HTTP_ERROR_FALLBACK;(\d+)/);
  if (httpFallback) {
    return { status: Number(httpFallback[1]) };
  }
  return undefined;
}

export interface ActionLogContext {
  route: string;
  projectId?: string;
  sessionId?: string;
}

/**
 * Wraps a server action body with request lifecycle logs (request.start / request.end / request.error).
 * Authorization must still happen inside `body`: server actions are public POST endpoints.
 */
export async function runLoggedAction(
  logger: AppLogger,
  context: ActionLogContext,
  body: (requestLog: RequestLogContext, setMeta: (meta: LogMeta) => void) => Promise<void>
): Promise<void> {
  const requestLog = logRequestStart(logger, { ...context, method: "SERVER_ACTION" });
  let endMeta: LogMeta = {};
  const setMeta = (meta: LogMeta) => {
    endMeta = { ...endMeta, ...meta };
  };

  try {
    await body(requestLog, setMeta);
    logRequestEnd(logger, requestLog, 200, endMeta);
  } catch (error) {
    const outcome = controlFlowOutcome(error);
    if (outcome) {
      logRequestEnd(logger, requestLog, outcome.status, { ...endMeta, ...(outcome.redirectTo ? { redirectTo: outcome.redirectTo } : {}) });
    } else {
      logRequestError(logger, requestLog, error, endMeta);
    }
    throw error;
  }
}
