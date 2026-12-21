import { beforeEach } from "vitest";

import { resetAuthTerminalStoreForTests } from "@/lib/claude/auth-terminal-store";
import { resetBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { resetClaudeSessionStoreForTests } from "@/lib/claude/session-store";
import { resetDatabaseForTests } from "@/lib/mock-db";
import { resetOAuthStateForTests } from "@/lib/oauth";
import { resetSchedulerForTests } from "@/lib/scheduler";

beforeEach(() => {
  resetAuthTerminalStoreForTests();
  resetBackgroundJobsForTests();
  resetClaudeSessionStoreForTests();
  resetDatabaseForTests();
  resetOAuthStateForTests();
  resetSchedulerForTests();
});
