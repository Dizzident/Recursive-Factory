import { describe, expect, it } from "vitest";

import { canAccessRoute, hasProjectMembership } from "../lib/access-rules";

describe("access rules", () => {
  it("allows only admin to /admin", () => {
    expect(canAccessRoute("/admin", "admin")).toBe(true);
    expect(canAccessRoute("/admin", "power_user")).toBe(false);
    expect(canAccessRoute("/admin", "standard")).toBe(false);
  });

  it("allows power user and admin to /agents and /improvement-pipeline", () => {
    expect(canAccessRoute("/agents", "power_user")).toBe(true);
    expect(canAccessRoute("/agents", "admin")).toBe(true);
    expect(canAccessRoute("/agents", "standard")).toBe(false);

    expect(canAccessRoute("/improvement-pipeline", "power_user")).toBe(true);
    expect(canAccessRoute("/improvement-pipeline", "admin")).toBe(true);
    expect(canAccessRoute("/improvement-pipeline", "standard")).toBe(false);
  });

  it("allows power user and admin to /playbooks", () => {
    expect(canAccessRoute("/playbooks", "power_user")).toBe(true);
    expect(canAccessRoute("/playbooks/pb-1", "admin")).toBe(true);
    expect(canAccessRoute("/playbooks", "standard")).toBe(false);
  });

  it("checks project membership", () => {
    const members = [
      { userId: "u1", projectId: "p1" },
      { userId: "u2", projectId: "p2" }
    ];

    expect(hasProjectMembership(members, "u1", "p1")).toBe(true);
    expect(hasProjectMembership(members, "u1", "p2")).toBe(false);
  });
});
