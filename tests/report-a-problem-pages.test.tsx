/** Every main navigation page offers "Report a problem", and only as a page report: no check-in prompt. */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get(name: string) {
      const value = cookieStore.get(name);
      return value ? { name, value } : undefined;
    },
    set(name: string, value: string) {
      cookieStore.set(name, value);
    },
    delete(name: string) {
      cookieStore.delete(name);
    }
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("@/components/live-refresh", () => ({ LiveRefresh: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

const slots = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/components/feedback-widget", () => ({
  FeedbackWidget: (props: Record<string, unknown>) => {
    slots.push(props);
    return <button type="button">Report a problem</button>;
  }
}));

import AdminPage from "@/app/(workspace)/admin/page";
import AgentsPage from "@/app/(workspace)/agents/page";
import DashboardPage from "@/app/(workspace)/dashboard/page";
import PipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import PlaybooksPage from "@/app/(workspace)/playbooks/page";
import ProjectsPage from "@/app/(workspace)/projects/page";
import { loginWithInternalOAuth } from "@/lib/auth";

const PAGES = [
  ["/dashboard", DashboardPage],
  ["/projects", ProjectsPage],
  ["/improvement-pipeline", PipelinePage],
  ["/playbooks", PlaybooksPage],
  ["/agents", AgentsPage],
  ["/admin", AdminPage]
] as const;

beforeEach(async () => {
  slots.length = 0;
  cookieStore.clear();
  expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
});

describe("Report a problem on the main pages", () => {
  it.each(PAGES)("%s shows it as a page report without a prompt", async (path, Page) => {
    const element = await (Page as (props: { searchParams: Promise<Record<string, string>> }) => Promise<React.ReactNode>)({ searchParams: Promise.resolve({}) });
    const html = renderToStaticMarkup(<>{element}</>);
    expect(html).toContain("Report a problem");
    expect(slots).toEqual([expect.objectContaining({ subjectType: "page", subjectId: path, pagePath: path, promptKey: undefined })]);
  });
});
