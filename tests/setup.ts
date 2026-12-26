import { afterAll, afterEach, beforeEach } from "vitest";

import { resetAuthTerminalStoreForTests } from "@/lib/claude/auth-terminal-store";
import { resetBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { resetPermissionRequestsForTests } from "@/lib/claude/permission-state";
import { resetReservedSlotsForTests } from "@/lib/parallel/capacity";
import { resetHostBackoffForTests } from "@/lib/agent-host/backoff";
import { resetClaudeSessionStoreForTests } from "@/lib/claude/session-store";
import { resetDatabaseForTests } from "@/lib/mock-db";
import { resetOAuthStateForTests } from "@/lib/oauth";
import { closeDbForTests } from "@/lib/db/connection";
import { resetSchedulerForTests } from "@/lib/scheduler";
import { resetStartBackoffForTests } from "@/lib/dispatch/start-backoff";
import { resetDispatchListenersForTests } from "@/lib/dispatch/events";
import { resetProjectLocksForTests } from "@/lib/dispatch/lock";
import { resetWorkflowListenersForTests } from "@/lib/workflows/signals";
import { removeTempDirs } from "./temp";

afterEach(async () => {
  // Hosts started by a test (in-process) are stopped here; the dynamic import keeps tests that do not use one light.
  const { closeTestHosts } = await import("./agent-host-harness");
  resetClaudeSessionStoreForTests();
  await closeTestHosts();
  // After the hosts: their processes work in these directories.
  removeTempDirs();
});

afterAll(() => {
  // Every test file has its own database, kept until the run ends (tests/env-setup-lib.ts). Closing it deletes its
  // write-ahead log (about 4 MB), which for all files together would fill a /tmp that is kept in memory.
  closeDbForTests();
});

beforeEach(() => {
  // The second check of hard stops would start a real `claude` call; tests of it switch it on with a fake runner.
  process.env.RF_HARD_STOP_JUDGE = "0";
  resetHostBackoffForTests();
  resetAuthTerminalStoreForTests();
  resetBackgroundJobsForTests();
  resetPermissionRequestsForTests();
  resetReservedSlotsForTests();
  resetClaudeSessionStoreForTests();
  resetDatabaseForTests();
  resetOAuthStateForTests();
  resetSchedulerForTests();
  resetStartBackoffForTests();
  resetDispatchListenersForTests();
  resetProjectLocksForTests();
  resetWorkflowListenersForTests();
});
