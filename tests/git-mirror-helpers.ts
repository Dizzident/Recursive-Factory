// Lays out private git mirrors as lib/git-network.ts does, for tests of their removal.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { vi } from "vitest";

import { makePassableTempDir } from "./temp";

/** A mirror root of this test's own. The caller calls vi.unstubAllEnvs() in afterEach. */
export function stubMirrorRoot(): string {
  const root = makePassableTempDir("rf-mirrors-");
  vi.stubEnv("RF_GIT_MIRROR_ROOT", root);
  return root;
}

export function mirrorPath(root: string, projectId: string, owner: string, name: string): string {
  return join(root, "mirrors", projectId.toLowerCase(), `${owner}__${name}.git`.toLowerCase());
}

/** A mirror with one file in it; the folders above it have the modes the app gives them. */
export function seedMirror(root: string, projectId: string, owner: string, name: string): string {
  const path = mirrorPath(root, projectId, owner, name);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
  chmodSync(join(root, "mirrors"), 0o711);
  chmodSync(join(root, "mirrors", projectId.toLowerCase()), 0o711);
  return path;
}

export const mirrorExists = (path: string) => existsSync(join(path, "HEAD"));
