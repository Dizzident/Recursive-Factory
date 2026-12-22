// Leaks on purpose (see vitest.config.mts beside this file). The directory goes with the run's temp root.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "vitest";

it("leaves a directory behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "rf-planted-"));
  mkdirSync(join(dir, "nested-dir-name"));
  writeFileSync(join(dir, "nested-dir-name", "nested-file-name"), "planted-file-contents");
});
