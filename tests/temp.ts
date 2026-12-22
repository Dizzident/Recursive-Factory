// Temp directories for tests. tests/setup.ts removes them after each test, once the hosts the test started have
// stopped. A directory that must outlive one test is not created here: remove it in the file's own afterAll.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const made = new Set<string>();

/** A new directory (mode 0700, as the agent host socket checks require) that lasts until the current test ends. */
export function makeTempDir(prefix: string, parent: string = tmpdir()): string {
  const dir = mkdtempSync(join(parent, prefix));
  made.add(dir);
  chmodSync(dir, 0o700);
  return dir;
}

/**
 * Run as root (the CI container runs the tests as root, like the app), the code under test switches to a project's
 * user for chmod and git, and that user must be able to pass through the folders above its project folder, as it
 * can through the production code root. This mode lets other users pass through but not list; as any other user it
 * is 0700, like makeTempDir.
 */
export const PASSABLE_MODE = process.getuid?.() === 0 ? 0o711 : 0o700;

/** Like makeTempDir, for a code root or checkout that a project's user must reach when the tests run as root. */
export function makePassableTempDir(prefix: string, parent: string = tmpdir()): string {
  const dir = makeTempDir(prefix, parent);
  chmodSync(dir, PASSABLE_MODE);
  return dir;
}

export function removeTempDirs(): void {
  for (const dir of made) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    made.delete(dir);
  }
}
