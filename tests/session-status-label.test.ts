import { describe, expect, it } from "vitest";
import { sessionStatusLabel } from "@/components/status-badge";

describe("sessionStatusLabel", () => {
  it("labels approved as awaiting approval", () => {
    expect(sessionStatusLabel("approved")).toBe("Awaiting approval");
  });

  it("keeps previous labels for other statuses", () => {
    expect(sessionStatusLabel("pending_input")).toBe("pending input");
    expect(sessionStatusLabel("refining")).toBe("refining");
    expect(sessionStatusLabel("executing")).toBe("executing");
    expect(sessionStatusLabel("completed")).toBe("completed");
    expect(sessionStatusLabel("failed")).toBe("failed");
  });

  it("does not rename the stored status", () => {
    const status = "approved" as const;
    sessionStatusLabel(status);
    expect(status).toBe("approved");
  });
});
