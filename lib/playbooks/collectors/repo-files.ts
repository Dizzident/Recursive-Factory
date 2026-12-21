import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { sharedCheckoutPath } from "@/lib/session-workspace";
import type { CollectorContext } from "./types";

const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "coverage", "dist", "build", ".data"]);
const MAX_FILES = 5000;

export function repoRootFor(context: CollectorContext): string {
  return context.repoRoot ?? sharedCheckoutPath(context.project.id);
}

/** Repo-relative paths of regular files (no symlinks), sorted; skips dependency and build folders. Bounded. */
export function listRepoFiles(root: string, accept: (relativePath: string) => boolean = () => true): string[] {
  const found: string[] = [];
  if (!existsSync(root)) return found;
  const walk = (dir: string) => {
    if (found.length >= MAX_FILES) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(full);
      } else if (stat.isFile()) {
        const rel = relative(root, full).split("\\").join("/");
        if (accept(rel)) found.push(rel);
      }
    }
  };
  walk(root);
  return found;
}

export function readTextFile(root: string, relativePath: string, maxBytes: number): string | undefined {
  try {
    const full = join(root, relativePath);
    const stat = lstatSync(full);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    const text = readFileSync(full, "utf8");
    return text.includes("\u0000") ? undefined : text;
  } catch {
    return undefined;
  }
}
