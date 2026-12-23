/** A user disconnecting their own GitHub accounts: revoke first, remove without revoking only after a failure. */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ userId: "u-standard" }));
vi.mock("@/lib/auth", () => ({ requireSessionUser: vi.fn(async () => ({ id: session.userId, role: "admin" })) }));
vi.mock("next/link", () => ({ default: (props: { href: string; children: unknown }) => <a href={props.href}>{props.children as never}</a> }));
vi.mock("@/components/live-refresh", () => ({ LiveRefresh: () => null }));

const redirects = vi.hoisted(() => [] as string[]);
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  redirect: (url: string) => {
    redirects.push(url);
    throw new Error("NEXT_REDIRECT");
  }
}));

import { disconnectGithubAction, removeGithubWithoutRevokingAction } from "@/app/(workspace)/projects/actions";
import ProjectsPage from "@/app/(workspace)/projects/page";
import { getDb } from "@/lib/db/connection";
import { disconnectGithubAccount, removeGithubAccountWithoutRevoking } from "@/lib/github-disconnect";
import { connectGithubForUserOrg, importProjectFromGithub, listAutopilotAudit, listGithubConnectionsForUser, upsertGithubAppCredentials } from "@/lib/mock-db";

const SECRET = "client-secret-value-123";
const TOKEN = "gho_disconnectTokenValue0001";
const logged = vi.hoisted(() => [] as string[]);
// Everything handed to the logger, before its own redaction: the code must not pass a secret at all.
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  const record = (...args: unknown[]) => void logged.push(JSON.stringify(args));
  return { ...actual, getLogger: () => ({ debug: record, info: record, warn: record, error: record }) };
});
let answers: Array<number | Error> = [];
let calls: Array<{ url: string; init: RequestInit }> = [];

beforeEach(() => {
  session.userId = "u-standard";
  redirects.length = 0;
  logged.length = 0;
  answers = [];
  calls = [];
  upsertGithubAppCredentials({ clientId: "cid", clientSecret: SECRET, callbackUrl: "https://app.example/cb" });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const answer = answers.shift() ?? 204;
    if (answer instanceof Error) throw answer;
    return new Response(null, { status: answer });
  });
  connectGithubForUserOrg({ userId: "u-standard", githubOrg: "mine", accessToken: TOKEN });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const names = (userId = "u-standard") => listGithubConnectionsForUser(userId).map((entry) => entry.githubOrg);
const form = (githubOrg: string) => {
  const data = new FormData();
  data.set("githubOrg", githubOrg);
  data.set("userId", "u-standard");
  return data;
};
const modal = async () => renderToStaticMarkup(await ProjectsPage({ searchParams: Promise.resolve({ modal: "githubSettingsModal" }) }));
const makeUnreadable = () =>
  getDb().prepare("UPDATE records SET json = json_set(json, '$.accessTokenEncrypted.ciphertext', 'AAAA') WHERE type = 'github_authorization'").run();

describe("disconnecting a GitHub account", () => {
  it("revokes the token with the app's id and secret, then removes the connection", async () => {
    expect(await disconnectGithubAccount("u-standard", "mine")).toBe("disconnected");
    expect(names()).toEqual([]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.github.com/applications/cid/token");
    expect(calls[0]!.init.method).toBe("DELETE");
    expect(calls[0]!.init.body).toBe(JSON.stringify({ access_token: TOKEN }));
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from(`cid:${SECRET}`).toString("base64")}`);
  });

  it("removes a token GitHub says is already invalid", async () => {
    answers = [422, 401];
    expect(await disconnectGithubAccount("u-standard", "mine")).toBe("disconnected");
    expect(names()).toEqual([]);
  });

  it.each([
    ["GitHub refuses and the token still works", [422, 200]],
    ["a 404 while the token still works", [404, 200]],
    ["GitHub cannot be reached", [new Error(`boom ${TOKEN}`)]],
    ["the check is rate limited", [500, 403]]
  ])("keeps the token when %s, and a retry finishes", async (_case, failing) => {
    answers = [...failing];
    expect(await disconnectGithubAccount("u-standard", "mine")).toBe("revoke_failed");
    expect(listGithubConnectionsForUser("u-standard")).toEqual([{ githubOrg: "mine", status: "connected", revokeFailed: true }]);
    expect(await disconnectGithubAccount("u-standard", "mine")).toBe("disconnected");
    expect(names()).toEqual([]);
  });

  it("removes without revoking only after a failed attempt, once, and audits it", async () => {
    expect(removeGithubAccountWithoutRevoking("u-standard", "mine")).toBe("not_allowed");
    expect(names()).toEqual(["mine"]);
    expect(listAutopilotAudit("")).toEqual([]);

    answers = [500, 200];
    await disconnectGithubAccount("u-standard", "mine");
    expect(removeGithubAccountWithoutRevoking("u-standard", "mine")).toBe("removed_unrevoked");
    expect(removeGithubAccountWithoutRevoking("u-standard", "mine")).toBe("not_found");
    expect(names()).toEqual([]);
    expect(listAutopilotAudit("")).toEqual([expect.objectContaining({ actor: "u-standard", ruleId: "github.remove_without_revoke" })]);
  });

  it("forgets the failed attempt when the account is connected again", async () => {
    answers = [500, 200];
    await disconnectGithubAccount("u-standard", "mine");
    connectGithubForUserOrg({ userId: "u-standard", githubOrg: "mine", accessToken: "gho_newer" });
    expect(removeGithubAccountWithoutRevoking("u-standard", "mine")).toBe("not_allowed");
  });

  it.each([
    ["succeeds", [204]],
    ["fails", [500, 200]]
  ])("leaves a connection made again while a revoke that %s was under way", async (_case, statuses) => {
    answers = [...statuses];
    const pending = disconnectGithubAccount("u-standard", "mine");
    connectGithubForUserOrg({ userId: "u-standard", githubOrg: "mine", accessToken: "gho_newer" });
    expect(await pending).toBe("changed");
    expect(listGithubConnectionsForUser("u-standard")).toEqual([{ githubOrg: "mine", status: "connected", revokeFailed: false }]);
    expect(removeGithubAccountWithoutRevoking("u-standard", "mine")).toBe("not_allowed");
  });

  it("is not undone by an import that was waiting for GitHub", async () => {
    const result = await importProjectFromGithub({
      name: "Late",
      description: "d",
      repository: "acme/thing",
      createdByUserId: "u-standard",
      fetchRepository: async () => {
        await disconnectGithubAccount("u-standard", "mine");
        return { ok: true, value: { id: "1", owner: "acme", name: "thing", githubUrl: "https://github.com/acme/thing", defaultBranch: "main", archived: false, canPush: true } };
      }
    });
    expect(result).toMatchObject({ ok: false, error: "github_not_connected" });
    expect(names()).toEqual([]);
  });

  it.each([
    ["disconnected", "status", "border-success bg-success/10"],
    ["removed_unrevoked", "status", "border-warning bg-warning/10"],
    ["revoke_failed", "alert", "border-danger bg-danger/10"]
  ])("shows the result %s as a bordered %s message", async (githubResult, role, classes) => {
    const html = renderToStaticMarkup(await ProjectsPage({ searchParams: Promise.resolve({ modal: "githubSettingsModal", githubResult }) }));
    expect(html).toContain(`role="${role}" class="border px-3 py-2 text-sm ${classes}`);
  });

  it("gives the removing buttons the destructive style and square account cards", async () => {
    answers = [500, 200];
    await disconnectGithubAccount("u-standard", "mine");
    const html = await modal();
    const accounts = html.slice(html.indexOf("Your GitHub Accounts"));
    const buttons = accounts.match(/<button[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toContain("border-danger");
      expect(button).toContain("hover:bg-danger");
      // PendingSubmitButton: disabled while the submit is waiting.
      expect(button).toContain('aria-busy="false"');
    }
    expect(accounts).not.toContain("rounded");
  });

  it("ignores a result code from a crafted link", async () => {
    const html = renderToStaticMarkup(await ProjectsPage({ searchParams: Promise.resolve({ modal: "githubSettingsModal", githubResult: "__proto__" }) }));
    expect(html).toContain("Your GitHub Accounts");
  });

  it.each(["u-standard", "u-power"])("does not revoke a token another connection of %s still uses", async (otherUser) => {
    connectGithubForUserOrg({ userId: otherUser, githubOrg: "other", accessToken: TOKEN });
    expect(await disconnectGithubAccount("u-standard", "mine")).toBe("removed_shared");
    expect(calls).toEqual([]);
    expect(names(otherUser)).toContain("other");
    expect(names()).not.toContain("mine");
  });

  it("shows an unreadable token as such and never sends it; removing it takes the explicit step", async () => {
    makeUnreadable();
    expect(await modal()).toContain("Unreadable: re-connect or remove");
    expect(await disconnectGithubAccount("u-standard", "mine")).toBe("revoke_failed");
    expect(calls).toEqual([]);
    expect(removeGithubAccountWithoutRevoking("u-standard", "mine")).toBe("removed_unrevoked");
  });

  it("lets nobody else list, disconnect or remove it, an admin included", async () => {
    answers = [500, 200];
    await disconnectGithubAccount("u-standard", "mine");
    session.userId = "u-admin";
    expect(await modal()).not.toContain(">mine");
    for (const action of [disconnectGithubAction, removeGithubWithoutRevokingAction]) {
      await expect(action(form("mine"))).rejects.toThrow("NEXT_REDIRECT");
      expect(redirects.at(-1)).toBe("/projects?modal=githubSettingsModal&githubResult=not_found");
    }
    expect(names()).toEqual(["mine"]);
  });

  it("never shows the token or client secret in logs, redirects, URLs or the page", async () => {
    answers = [new Error(`request with ${TOKEN} and ${SECRET} failed`)];
    await expect(disconnectGithubAction(form("mine"))).rejects.toThrow("NEXT_REDIRECT");
    const html = await modal();
    expect(html).toContain("Remove without revoking");
    expect(html).toContain("still works at GitHub");
    await expect(removeGithubWithoutRevokingAction(form("mine"))).rejects.toThrow("NEXT_REDIRECT");
    const seen = [html, await modal(), ...redirects, ...logged, ...calls.map((call) => call.url), JSON.stringify(listAutopilotAudit(""))].join("\n");
    expect(logged.length).toBeGreaterThan(0);
    for (const hidden of [TOKEN, SECRET, Buffer.from(`cid:${SECRET}`).toString("base64")]) {
      expect(seen).not.toContain(hidden);
    }
  });
});
