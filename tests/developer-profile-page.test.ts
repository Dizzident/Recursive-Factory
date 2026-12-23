/**
 * The developer profile screen and its save action, with the same seams as playbooks-pages.test.tsx: a cookie jar for
 * `next/headers`, stand-ins for next/link and next/cache, and the real test store.
 */
import { createElement } from "react";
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

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

vi.mock("next/link", async () => {
  const react = await import("react");
  return { default: ({ children, ...rest }: Record<string, unknown>) => react.createElement("a", rest, children as never) };
});

import { saveDeveloperProfileAction } from "@/app/(workspace)/playbooks/developer-profile/actions";
import DeveloperProfilePage from "@/app/(workspace)/playbooks/developer-profile/page";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { getDb } from "@/lib/db/connection";
import { createProject, getDeveloperProfile, listAttentionItems, listAutopilotAudit } from "@/lib/mock-db";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { makePlaybook } from "./playbooks-helpers";
import type { DeveloperProfileContent } from "@/lib/types";

const PROJECT = "p-recursive-core";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

const content = (changes: Partial<DeveloperProfileContent> = {}): DeveloperProfileContent => ({
  languages: [{ name: "TypeScript", patterns: ["*.ts"], rules: [] }],
  unmatched: "enforce",
  ...changes
});

function save(value: unknown, baseVersion = 0, projectId = PROJECT) {
  const data = new FormData();
  data.set("projectId", projectId);
  data.set("baseVersion", String(baseVersion));
  data.set("content", typeof value === "string" ? value : JSON.stringify(value));
  data.set("note", "why");
  return saveDeveloperProfileAction({ status: "idle" }, data);
}

const render = async (query: Record<string, string> = {}) => renderToStaticMarkup(createElement("div", null, await DeveloperProfilePage({ searchParams: Promise.resolve(query) })));

const redirected = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return controlFlowOutcome(error)?.redirectTo;
};

beforeEach(() => signInAs("admin"));

describe("saving the developer profile", () => {
  it("saves a version and shows it with its history", async () => {
    expect(await render({ projectId: PROJECT })).toContain("No developer profile");
    expect(await save(content())).toMatchObject({ status: "saved", version: 1, loosened: [] });
    const html = await render({ projectId: PROJECT });
    expect(html).toContain("In force: version 1");
    expect(html).toContain("Version 1");
    expect(html).toContain("why");
    expect(await render({ projectId: PROJECT, version: "7" })).toContain("That version could not be shown");
  });

  it("lets a power user tighten but not loosen, however often they try", async () => {
    await save(content());
    await signInAs("power");
    const rules = [{ text: "Keep it tidy", mode: "report" as const }];
    const tighter = content({ languages: [{ name: "TypeScript", patterns: ["*.ts"], rules }] });
    expect(await save(tighter, 1)).toMatchObject({ status: "saved", version: 2 });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await save(content(), 2);
      expect(result).toMatchObject({ status: "error" });
      expect(JSON.stringify(result)).toContain("only an administrator may loosen");
    }
    expect(getDeveloperProfile(PROJECT)?.version).toBe(2);
  });

  it("refuses a power user's save over a damaged profile, where no loosening could be told", async () => {
    await save(content());
    const damaged = JSON.stringify({ id: PROJECT, projectId: PROJECT, version: 1, languages: "all", unmatched: "enforce" });
    const stored = () => (getDb().prepare("SELECT json FROM records WHERE type = 'developer_profile' AND id = ?").get(PROJECT) as { json: string }).json;
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'developer_profile' AND id = ?").run(damaged, PROJECT);
    await signInAs("power");
    const result = await save(content({ unmatched: "note" }), 1);
    expect(result).toMatchObject({ status: "error" });
    expect(JSON.stringify(result)).toContain("could not be read");
    expect(stored()).toBe(damaged);
  });

  it("records an administrator's loosening, and puts it in the inbox where there is no daily digest", async () => {
    await save(content());
    expect(await save(content({ unmatched: "note" }), 1)).toMatchObject({ status: "saved", version: 2 });
    expect(listAutopilotAudit(PROJECT).find((entry) => entry.summary === "Loosened the developer profile (version 2)")).toMatchObject({ actor: "u-admin" });
    expect(listAttentionItems({ projectIds: [PROJECT] }).map((item) => item.title)).toContain("Developer profile loosened (version 2)");
  });

  it.each([["the inbox stands in for the digest", false], ["there is a daily digest", true]])("keeps language names and rule text out of what lists a loosening when %s", async (_name, digest) => {
    const rules = [{ text: "Quokkas stay nocturnal", mode: "report" as const }];
    await save(content({ languages: [...content().languages, { name: "Zanzibarish", patterns: ["*.zz"], rules }] }));
    const orchestrator = digest ? makePlaybook({ name: "Orchestrator", category: "orchestrator" }) : undefined;
    const result = await save(content(), 1);
    expect(result).toMatchObject({ status: "saved", loosened: ["Removed the language Zanzibarish."] });
    if (orchestrator) applyPlaybookReport(orchestrator, { id: "pr-1" } as never, { health: "ok", summary: "Fine.", findings: [] } as never);
    const listed = JSON.stringify([listAttentionItems({ projectIds: [PROJECT] }), listAutopilotAudit(PROJECT)]);
    expect(listed).toContain("Removed language 2.");
    expect(listed).toContain(digest ? "Developer profile loosened:" : "Developer profile loosened (version 2)");
    expect(listed).not.toMatch(/Zanzibarish|Quokkas/);
  });

  it("refuses a flagged line by name, a stale save, an unchanged one and unreadable input", async () => {
    const flagged = content({ languages: [{ name: "TypeScript", patterns: ["*.ts"], rules: [{ text: "Will not require a password", mode: "report" }] }] });
    expect(JSON.stringify(await save(flagged))).toContain("Will not require a password");
    expect(await save("{nonsense")).toMatchObject({ status: "error" });
    expect(getDeveloperProfile(PROJECT)).toBeUndefined();
    await save(content());
    expect(await save(content({ unmatched: "report" }), 0)).toMatchObject({ status: "error", tone: "warning" });
    expect(await save(content(), 1)).toMatchObject({ status: "unchanged" });
  });
});

describe("who may use the developer profile screen", () => {
  it("turns a standard user away from the page and the action", async () => {
    await signInAs("dev");
    expect(await redirected(render({ projectId: PROJECT }))).toBe("/dashboard");
    expect(await redirected(save(content()))).toBe("/dashboard");
    expect(getDeveloperProfile(PROJECT)).toBeUndefined();
  });

  it("shows a power user outside the project nothing and saves nothing", async () => {
    const project = createProject({ name: "Private", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" });
    expect(await save(content({ languages: [{ name: "Hidden", patterns: ["*.zz"], rules: [] }] }), 0, project.id)).toMatchObject({ status: "saved" });
    await signInAs("power");
    const html = await render({ projectId: project.id });
    expect(html).toContain("You do not have access to that project");
    expect(html).not.toContain("*.zz");
    expect(await save(content(), 1, project.id)).toMatchObject({ status: "error" });
    expect(getDeveloperProfile(project.id)?.version).toBe(1);
  });
});
