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

export function removeTempDirs(): void {
  for (const dir of made) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    made.delete(dir);
  }
}
