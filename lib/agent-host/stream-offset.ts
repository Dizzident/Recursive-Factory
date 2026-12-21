/** Where a (re)connecting browser continues: the SSE Last-Event-ID header, or ?from=, else the whole conversation. */
export function resolveStartOffset(request: Request): number {
  const url = new URL(request.url);
  const raw = request.headers.get("last-event-id") ?? url.searchParams.get("from") ?? "";
  const last = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(last) || last < 0) {
    return 0;
  }
  // Last-Event-ID is the last offset received; the next one to send is after it. ?from= is the first one wanted.
  return request.headers.get("last-event-id") ? Math.floor(last) + 1 : Math.floor(last);
}
