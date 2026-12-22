/** The `?tail=N` a browser asks for, unless it says where to continue (Last-Event-ID or ?from=). Invalid values are ignored. */
export function resolveTail(request: Request): number | undefined {
  const url = new URL(request.url);
  if (request.headers.get("last-event-id") !== null || url.searchParams.get("from") !== null) {
    return undefined;
  }
  const raw = url.searchParams.get("tail")?.trim() ?? "";
  const tail = Number(raw);
  return /^\d+$/.test(raw) && Number.isSafeInteger(tail) && tail > 0 ? tail : undefined;
}

/**
 * Where a (re)connecting browser continues: the SSE Last-Event-ID header, or ?from=, else the latest ?tail= events of
 * the `nextOffset` logged ones, else the whole conversation.
 */
export function resolveStartOffset(request: Request, nextOffset?: number): number {
  const tail = resolveTail(request);
  if (tail !== undefined && nextOffset !== undefined) {
    return Math.max(0, nextOffset - tail);
  }
  const url = new URL(request.url);
  const raw = request.headers.get("last-event-id") ?? url.searchParams.get("from") ?? "";
  const last = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(last) || last < 0) {
    return 0;
  }
  // Last-Event-ID is the last offset received; the next one to send is after it. ?from= is the first one wanted.
  return request.headers.get("last-event-id") ? Math.floor(last) + 1 : Math.floor(last);
}
