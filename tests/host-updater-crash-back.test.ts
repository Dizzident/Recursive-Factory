/** An update that goes back after the new agent host was in place, cut off at every single step (tests/host-updater-cuts.ts). */
import { afterEach, describe, it, vi } from "vitest";

import { cutEveryStep } from "./host-updater-cuts";

afterEach(() => {
  vi.unstubAllEnvs();
});

const GROUPS = Number(process.env.RF_UPDATER_CRASH_GROUPS ?? 4);
describe("an update that goes back after the new agent host was in place, cut off at every step", () => {
  it.each(Array.from({ length: GROUPS }, (_, group) => group))("settles after a cut at any event of group %i", { timeout: 600_000 }, (group) => {
    cutEveryStep("back", group, GROUPS);
  });
});
