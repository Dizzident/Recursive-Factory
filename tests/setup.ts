import { beforeEach } from "vitest";

import { resetClaudeSessionStoreForTests } from "@/lib/claude/session-store";
import { resetDatabaseForTests } from "@/lib/mock-db";
import { resetOAuthStateForTests } from "@/lib/oauth";
import { resetSchedulerForTests } from "@/lib/scheduler";

beforeEach(() => {
  resetClaudeSessionStoreForTests();
  resetDatabaseForTests();
  resetOAuthStateForTests();
  resetSchedulerForTests();
});
