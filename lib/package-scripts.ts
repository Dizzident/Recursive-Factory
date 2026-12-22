/**
 * The npm scripts of a repository's root package.json. The file belongs to the repository, not to this app, so by
 * default only a plain file of a sensible size is read: a symbolic link could point anywhere the app can read.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

export type PackageScripts =
  | { status: "missing" }
  | { status: "unreadable" }
  | { status: "ok"; scripts: Record<string, string> };

function readPlainFile(path: string): string {
  // Non-blocking, so that opening a named pipe returns instead of waiting for a writer.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_PACKAGE_JSON_BYTES) {
      throw new Error("package.json is not a plain file of a readable size");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Never throws. `followLinks` reads the file as npm would, for the checks that run npm in that directory anyway. */
export function readPackageScripts(dir: string, options: { followLinks?: boolean } = {}): PackageScripts {
  const file = join(dir, "package.json");
  try {
    const text = options.followLinks ? readFileSync(file, "utf8") : readPlainFile(file);
    const parsed = JSON.parse(text) as { scripts?: Record<string, unknown> };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "unreadable" };
    }
    const scripts = Object.entries(parsed.scripts ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
    return { status: "ok", scripts: Object.fromEntries(scripts) };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable" };
  }
}

export function hasPackageScript(dir: string, name: string): boolean {
  const result = readPackageScripts(dir, { followLinks: true });
  return result.status === "ok" && Object.hasOwn(result.scripts, name);
}
