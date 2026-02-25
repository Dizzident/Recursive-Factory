import { createRequestId, type AppLogger, serializeError, type LogMeta } from "@/lib/logging/logger";

interface RequestLogContextInput {
  route: string;
  method: string;
  requestId?: string;
  userId?: string;
  projectId?: string;
  sessionId?: string;
  runtimeSessionId?: string;
}

export interface RequestLogContext extends RequestLogContextInput {
  requestId: string;
  startedAtMs: number;
}

export function logRequestStart(logger: AppLogger, input: RequestLogContextInput): RequestLogContext {
  const context: RequestLogContext = {
    ...input,
    requestId: input.requestId || createRequestId(),
    startedAtMs: Date.now()
  };

  logger.info("request.start", {
    requestId: context.requestId,
    route: context.route,
    method: context.method,
    userId: context.userId,
    projectId: context.projectId,
    sessionId: context.sessionId,
    runtimeSessionId: context.runtimeSessionId
  });

  return context;
}

export function logRequestEnd(logger: AppLogger, context: RequestLogContext, status: number, meta?: LogMeta): void {
  logger.info("request.end", {
    requestId: context.requestId,
    route: context.route,
    method: context.method,
    userId: context.userId,
    projectId: context.projectId,
    sessionId: context.sessionId,
    runtimeSessionId: context.runtimeSessionId,
    status,
    durationMs: Date.now() - context.startedAtMs,
    ...(meta || {})
  });
}

export function logRequestError(logger: AppLogger, context: RequestLogContext, error: unknown, meta?: LogMeta): void {
  logger.error("request.error", {
    requestId: context.requestId,
    route: context.route,
    method: context.method,
    userId: context.userId,
    projectId: context.projectId,
    sessionId: context.sessionId,
    runtimeSessionId: context.runtimeSessionId,
    durationMs: Date.now() - context.startedAtMs,
    error: serializeError(error),
    ...(meta || {})
  });
}
