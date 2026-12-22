/**
 * Evidence links of a thread point inside the app and nowhere else. Checked when written and again when rendered.
 * A path starting "//" or "/\\" is another host to a browser, and it drops tabs and newlines before parsing.
 */
export function isAppPath(href: unknown): href is string {
  return typeof href === "string" && /^\/(?![/\\])[^\\\s\u0000-\u001f\u007f]*$/.test(href);
}
