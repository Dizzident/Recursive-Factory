import { beforeEach } from "vitest";

import { resetDatabaseForTests } from "@/lib/mock-db";
import { resetOAuthStateForTests } from "@/lib/oauth";

beforeEach(() => {
  resetDatabaseForTests();
  resetOAuthStateForTests();
});
