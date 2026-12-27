import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(__dirname, "..");

/**
 * Builds the agent host bundles into a temp copy of the image's layout (`dist/` next to package.json and
 * node_modules), so tests run them with plain node and never touch the repository's own dist/.
 */
export function buildAgentHostBundle() {
  // Short, as are the directories tests make below it: the bundled host's socket path must stay under 108 characters.
  const dir = mkdtempSync(join(tmpdir(), "rfb-"));
  const remove = () => rmSync(dir, { recursive: true, force: true });
  copyFileSync(join(root, "package.json"), join(dir, "package.json"));
  symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir");
  const result = spawnSync(process.execPath, ["scripts/build-agent-host.mjs", join(dir, "dist")], { cwd: root, encoding: "utf8" });
  if (result.status !== 0) {
    remove();
    throw new Error(`the agent host bundle did not build: ${result.stderr}`);
  }
  return { dir, host: join(dir, "dist", "agent-host.js"), ctl: join(dir, "dist", "agent-host-ctl.js"), maintenanceCheck: join(dir, "dist", "maintenance-check.js"), holdForRollback: join(dir, "dist", "hold-for-rollback.js"), recordMainCommit: join(dir, "dist", "record-main-commit.js"), hostUpdateDoor: join(dir, "dist", "host-update-door.js"), remove };
}
