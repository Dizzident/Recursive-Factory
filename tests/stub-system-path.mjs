// Preload for tests that run scripts/bootstrap-project-users.mjs (`node --import`). The script starts its system
// commands with a fixed environment, so a test cannot put stand-ins on their PATH. This does it from outside, so the
// script itself needs no setting that would let anyone change the PATH in production.
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const { RF_TEST_STUB_BIN: bin, RF_TEST_SPAWN_LOG: log, RF_TEST_FAKE_ROOT: fakeRoot } = process.env;
const realSpawnSync = childProcess.spawnSync;

childProcess.spawnSync = (command, args, options = {}) => {
  // Without an `env` option a child gets this whole process's environment, so that is what is recorded.
  if (log) appendFileSync(log, `${JSON.stringify({ command, args, uid: options.uid, gid: options.gid, env: options.env ?? process.env })}\n`);
  // As a pretended root nothing is started at all: getent knows nobody, and everything else succeeds.
  if (fakeRoot) return { status: command === "getent" ? 2 : 0, stdout: "", stderr: "" };
  const env = options.env ?? process.env;
  return realSpawnSync(command, args, { ...options, env: bin ? { ...env, PATH: `${bin}:${env.PATH}` } : env });
};
syncBuiltinESMExports();

if (fakeRoot) process.getuid = () => 0;
