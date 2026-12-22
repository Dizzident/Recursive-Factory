import { TRANSIENT_PARAMS, type RawParams } from "@/components/list-filters";

/** Previous and next links of a paged list; they keep every filter in the URL. */
export function pageHref(path: string, params: RawParams, prefix: string, cursor: string | undefined, hash = ""): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (typeof value === "string" && value !== "" && name !== `${prefix}cursor` && !TRANSIENT_PARAMS.includes(name)) query.set(name, value);
  }
  if (cursor) query.set(`${prefix}cursor`, cursor);
  const text = query.toString();
  return `${path}${text ? `?${text}` : ""}${hash}`;
}

export function ListPager({
  path,
  params,
  page,
  prefix = "",
  hash = ""
}: {
  path: string;
  params: RawParams;
  page: { items: unknown[]; nextCursor?: string; prevCursor?: string };
  prefix?: string;
  hash?: string;
}) {
  // A cursor past the end of the list (rows changed since the link was made) leaves a way back.
  const stranded = page.items.length === 0 && Boolean(params[`${prefix}cursor`]);
  if (!page.nextCursor && !page.prevCursor && !stranded) return null;
  const link = (label: string, cursor: string | undefined) => (
    <a href={pageHref(path, params, prefix, cursor, hash)} className="rf-button-secondary">
      {label}
    </a>
  );
  return (
    <nav aria-label="Pages" className="mt-3 flex gap-2">
      {stranded ? link("First page", undefined) : null}
      {page.prevCursor ? link("Previous", page.prevCursor) : null}
      {page.nextCursor ? link("Next", page.nextCursor) : null}
    </nav>
  );
}
