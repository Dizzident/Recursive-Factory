/** The read-only "Check commands" panel on a project's Autonomy page. */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { inspectCheckout } from "@/lib/autonomy/finished-work";
import { PROJECT, fakeRunner } from "./autonomy-helpers";

beforeEach(() => {
  cookieStore.clear();
});

/** The panel's own markup, as the given account sees it. */
async function panelFor(account: "admin" | "power" | "dev"): Promise<string> {
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
  const html = renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({}) }));
  const panels = html.match(/<article[^>]*id="check-commands".*?<\/article>/gs) ?? [];
  expect(panels).toHaveLength(1);
  return panels[0]!;
}

const commandsIn = (panel: string) => [...panel.matchAll(/<code>(.*?)<\/code>/g)].map((match) => match[1]);

describe("check commands panel", () => {
  it.each(["admin", "power", "dev"] as const)("shows %s the three commands and nothing to change them with", async (account) => {
    const panel = await panelFor(account);
    expect(commandsIn(panel)).toEqual(["npm run typecheck", "npm test", "npm run lint"]);
    expect(panel).not.toMatch(/<(form|button|input|select|textarea|a)\b/);
  });

  it("names the commands the app runs on finished work, in that order", async () => {
    const { runner, calls } = fakeRunner();
    await inspectCheckout(PROJECT, { runner, hasScript: () => true });
    expect(commandsIn(await panelFor("dev"))).toEqual(calls.filter((call) => call.startsWith("npm ")));
  });
});
