import { readFileSync } from "node:fs";
import { join } from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const health = vi.hoisted(() => vi.fn());

vi.mock("@/lib/agent-host/update", () => ({ getAgentHostHealth: health }));
vi.mock("@/lib/auth", () => ({
  requireSessionUser: vi.fn(async () => ({ id: "u-test", role: "developer", email: "dev@example.test", username: "dev" })),
  signOut: vi.fn()
}));
vi.mock("@/lib/startup", () => ({ ensureApplicationRuntimeStarted: vi.fn() }));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("@/components/live-refresh", () => ({ LiveRefresh: () => null }));
vi.mock("@/components/main-nav", () => ({ MainNav: () => null }));
vi.mock("@/components/mobile-menu", () => ({ MobileMenu: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import AppLayout from "@/app/(workspace)/layout";
import { FRAME_STATUS_TIMEOUT_MS, FRAME_STATUS_TTL_MS, getFrameStatus, resetFrameStatusForTests } from "@/lib/frame-status";

const SOCKET = "/run/secret-place/agent-host.sock";
const FAILURE = "connect ENOENT boom-detail";

function answer(state: "ok" | "unreachable" | "protocol_mismatch" | "draining") {
  return { state, reachable: state !== "unreachable", socketPath: SOCKET, hostVersion: "host-9.9.9", running: 7, warnings: [FAILURE], error: FAILURE };
}

beforeEach(() => {
  resetFrameStatusForTests();
  health.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("getFrameStatus", () => {
  it.each([
    ["ok", "online"],
    ["unreachable", "degraded"],
    ["protocol_mismatch", "degraded"],
    ["draining", "degraded"]
  ] as const)("maps a host that is %s to %s", async (state, label) => {
    health.mockResolvedValue(answer(state));
    expect(await getFrameStatus()).toBe(label);
  });

  it("says unknown when the check throws", async () => {
    health.mockRejectedValue(new Error(FAILURE));
    expect(await getFrameStatus()).toBe("unknown");
  });

  it("says unknown when the check does not answer, without a second probe, and takes a late answer", async () => {
    vi.useFakeTimers();
    let respond: (value: ReturnType<typeof answer>) => void = () => {};
    health.mockImplementation(() => new Promise((resolve) => (respond = resolve)));

    const first = getFrameStatus();
    const second = getFrameStatus();
    await vi.advanceTimersByTimeAsync(FRAME_STATUS_TIMEOUT_MS);
    expect(await first).toBe("unknown");
    expect(await second).toBe("unknown");
    // Neither of these waits for the timer: the fake clock does not move.
    expect(await getFrameStatus()).toBe("unknown");
    await vi.advanceTimersByTimeAsync(FRAME_STATUS_TTL_MS);
    expect(await getFrameStatus()).toBe("unknown");
    expect(health).toHaveBeenCalledTimes(1);

    respond(answer("ok"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await getFrameStatus()).toBe("online");
    expect(health).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reuses an answer until it expires", async () => {
    vi.useFakeTimers();
    health.mockResolvedValueOnce(answer("ok")).mockResolvedValueOnce(answer("draining"));

    expect(await getFrameStatus()).toBe("online");
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(FRAME_STATUS_TTL_MS - 1);
    expect(await getFrameStatus()).toBe("online");
    expect(health).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await getFrameStatus()).toBe("degraded");
    expect(health).toHaveBeenCalledTimes(2);
  });
});

describe("the page frame", () => {
  const version = (JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")) as { version: string }).version;

  it.each([
    ["online", () => health.mockResolvedValue(answer("ok")), "System Online", "FACTORY::ONLINE", "success"],
    ["degraded", () => health.mockResolvedValue(answer("unreachable")), "System Degraded", "FACTORY::DEGRADED", "warning"],
    ["unknown", () => health.mockRejectedValue(new Error(`${FAILURE} ${SOCKET}`)), "System Status Unknown", "FACTORY::UNKNOWN", "muted"]
  ] as const)("shows %s in the header and the footer", async (label, arrange, chip, footer, colour) => {
    arrange();
    const html = renderToStaticMarkup(await AppLayout({ children: null }));
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    const bottom = html.slice(html.indexOf("<footer"), html.indexOf("</footer>"));

    expect(header).toContain(chip);
    expect(header).toContain(`bg-${colour}`);
    expect(header.includes("animate-pulse")).toBe(label === "online");
    expect(bottom).toContain(footer);
    expect(bottom).toContain(`text-${colour}`);
    expect(bottom).toContain(`bg-${colour}`);
    expect(bottom).toContain(`V: ${version}`);

    for (const invented of ["LAT", "MEM", "12ms", "128MB", "2.4.1"]) {
      expect(html).not.toContain(invented);
    }
    for (const detail of [SOCKET, "boom-detail", "host-9.9.9"]) {
      expect(html).not.toContain(detail);
    }
  });
});
