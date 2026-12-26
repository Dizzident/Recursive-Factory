/**
 * The `error` parameter carries codes and the pages show fixed sentences (lib/error-messages.ts). The real validators
 * and actions produce the messages here, so a reworded message that no longer has a sentence fails.
 */
import { readModelFields } from "@/lib/claude/models";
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
vi.mock("@/lib/playbooks/runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/playbooks/runner")>()),
  startPlaybookRun: vi.fn()
}));

import AdminPage from "@/app/(workspace)/admin/page";
import { approvePlaybookProposalAction, rejectPlaybookProposalAction } from "@/app/(workspace)/improvement-pipeline/actions";
import PipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import PlaybookDetailPage from "@/app/(workspace)/playbooks/[playbookId]/page";
import { createPlaybookAction, gradeRunAction, markReferenceExampleAction, restorePlaybookVersionAction, runPlaybookAction, updatePlaybookAction } from "@/app/(workspace)/playbooks/actions";
import NewPlaybookPage from "@/app/(workspace)/playbooks/new/page";
import PlaybooksPage from "@/app/(workspace)/playbooks/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { ADMIN_ERROR_CODES, adminErrorSentence, ERROR_CODES, errorCodes, errorSentences, FALLBACK_ERROR_SENTENCE } from "@/lib/error-messages";
import { createPlaybook, createPlaybookProposal, createPlaybookRun, setRoleModel, updatePlaybook } from "@/lib/mock-db";
import { setHumanGrade, validateGradeInput } from "@/lib/playbooks/grading";
import { MAX_PATTERNS } from "@/lib/playbooks/ownership";
import { approveProposal, rejectProposal } from "@/lib/playbooks/proposals";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { PLAYBOOK_LIMITS, validatePlaybookInput, type PlaybookInput } from "@/lib/playbooks/validation";
import { applyPlaybookConfig, snapshotPlaybook } from "@/lib/playbooks/versions";
import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

/** Codes the actions write into the address themselves: no validator message produces them. */
const ADDRESS_ONLY = ["invalid_update", "task_state_refused", "use_proposal_actions"];

beforeEach(async () => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
});

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

/** The whole redirect address, query included. */
async function addressOf(promise: Promise<unknown>): Promise<URL> {
  const digest = await promise.then(
    () => "",
    (error: unknown) => String((error as { digest?: unknown }).digest)
  );
  expect(digest).toMatch(/^NEXT_REDIRECT;/);
  return new URL(digest.split(";")[2], "http://app.test");
}

const codesOf = async (promise: Promise<unknown>) => (await addressOf(promise)).searchParams.get("error")!.split(",");

const escaped = (text: string) => renderToStaticMarkup(<p>{text}</p>).slice(3, -4);

function pendingProposal(change: Parameters<typeof createPlaybookProposal>[0]["change"]) {
  const playbook = makePlaybook({ name: "Proposal target" });
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  return createPlaybookProposal({
    playbookId: playbook.id,
    sourceRunId: run.id,
    change,
    rationale: "because",
    grade: { impact: 3, evidence: 3, risk: 3, effort: 3, priority: 50 },
    description: "d",
    proposedChange: "c"
  })!;
}

/** Every message the sources can produce, from the code that produces it. */
function producedMessages(): string[] {
  const long = "x".repeat(PLAYBOOK_LIMITS.textLength + 1);
  const invalid = (overrides: Partial<Record<keyof PlaybookInput, unknown>>) => validatePlaybookInput({ ...playbookInput(), ...overrides } as PlaybookInput);
  const many = Array.from({ length: MAX_PATTERNS + 1 }, (_, index) => `docs/${index}.md`);
  const messages = [
    ...invalid({ name: "", promptTemplate: "", category: "nope", description: long, instructions: long, trigger: { kind: "never" }, collectors: ["bogus"], windowHours: 0, budget: {}, effort: "huge", model: "a b", supervises: ["nope"] }),
    ...invalid({ name: "n".repeat(PLAYBOOK_LIMITS.nameLength + 1), promptTemplate: long, trigger: { kind: "cron", cron: "nope" }, reviewTargets: { mode: "category", category: "nope" } }),
    ...invalid({ reviewTargets: { mode: "ids", ids: [] }, supervises: ["plan"], ownedPaths: ["docs/**"] }),
    ...invalid({ reviewTargets: { mode: "some" }, owner: true }),
    ...invalid({ owner: true, ownedPaths: many, reviewPaths: many }),
    ...invalid({ owner: true, ownedPaths: ["", '../a"\nb'], reviewPaths: ["", "/etc"] })
  ];

  const failures = (result: ReturnType<typeof createPlaybook> | undefined) => (result && !result.ok ? result.errors : []);
  messages.push(...failures(createPlaybook(playbookInput({ projectId: "p-missing", agentId: "a-missing" }))));
  makePlaybook({ name: 'The "first" owner', owner: true, ownedPaths: ["docs/**"] });
  messages.push(...failures(createPlaybook(playbookInput({ owner: true, ownedPaths: ["docs/**"] }))));

  const playbook = makePlaybook();
  messages.push(...failures(applyPlaybookConfig(playbook.id, snapshotPlaybook(playbook), { author: "u-admin", note: "" })));

  const grade = validateGradeInput({});
  if (!grade.ok) messages.push(...grade.errors);
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  for (const id of ["pr-missing", run.id]) {
    const result = setHumanGrade(id, "u-admin", {});
    if (!result.ok) messages.push(...result.errors);
  }

  const decided = pendingProposal({ field: "model", value: "haiku" });
  const reason = rejectProposal(decided.proposal.id, "u-admin", " ");
  expect(rejectProposal(decided.proposal.id, "u-admin", "no")).toMatchObject({ ok: true });
  for (const result of [reason, rejectProposal(decided.proposal.id, "u-admin", "no"), approveProposal("pp-missing", "u-admin")]) {
    if (!result.ok) messages.push(result.error);
  }
  const { projectId: _projectId, ...dearer } = playbook;
  void _projectId;
  messages.push(...failures(updatePlaybook(playbook.id, { ...dearer, budget: { ...dearer.budget, maxBudgetUsd: dearer.budget.maxBudgetUsd + 1 } }, { author: "u-operator" })));
  for (const [role, author] of [["reviewer", "u-admin"], ["planner", "u-operator"]] as const) {
    const refused = setRoleModel("p-recursive-core", role as "planner", {}, author);
    if (!refused.ok) messages.push(...refused.errors);
  }
  messages.push(...[form({ model: "other" }), form({ otherModel: "claude-x" })].map((data) => readModelFields(data).problem!));
  // Deleting a playbook deletes its proposals, so no store call reaches this one: its wording is copied here.
  messages.push("The playbook no longer exists.");
  return messages;
}

/** The messages the actions write themselves, read from the codes in their redirects. */
async function actionCodes(): Promise<string[]> {
  const playbook = makePlaybook({ name: "Action target" });
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  const codes: string[] = [];
  for (const reason of ["already_running", "input_required", "update_waiting", "other"]) {
    vi.mocked(startPlaybookRun).mockReturnValueOnce({ ok: false, reason } as ReturnType<typeof startPlaybookRun>);
    codes.push(...(await codesOf(runPlaybookAction(form({ playbookId: playbook.id })))));
  }
  codes.push(...(await codesOf(markReferenceExampleAction(form({ runId: run.id })))));
  codes.push(...(await codesOf(markReferenceExampleAction(form({ runId: run.id, kind: "good", note: "n" })))));
  codes.push(...(await codesOf(restorePlaybookVersionAction(form({ playbookId: playbook.id, version: "99" })))));
  codes.push(...(await codesOf(gradeRunAction(form({ runId: run.id })))));
  cookieStore.clear();
  await loginWithInternalOAuth("power", "power");
  makeFactoryProject();
  codes.push(...(await codesOf(createPlaybookAction(form({ projectId: "p-recursive-factory" })))));
  return codes;
}

describe("error codes", () => {
  it("gives every message of the validators, grading, ownership and decisions its own code", () => {
    const messages = producedMessages();
    expect(messages.filter((message) => errorCodes([message]) === "unknown")).toEqual([]);
  });

  it("has a source for every code, and no code for text from nowhere", async () => {
    const produced = [...producedMessages().map((message) => errorCodes([message])), ...(await actionCodes())];
    expect(produced).not.toContain("unknown");
    // "Playbook not found." is the update action's answer to a playbook deleted under it.
    expect([...new Set([...produced, ...ADDRESS_ONLY, "not_found"])].sort()).toEqual([...ERROR_CODES].sort());
    expect(errorCodes(["Playbook not found."])).toBe("not_found");
    expect(errorCodes(["made up", "also made up"])).toBe("unknown");
    expect(errorCodes(["Name is required.", "Name is required.", "Unknown category."])).toBe("name_required,category_unknown");
  });

  it("redirects with codes only", async () => {
    const address = await addressOf(createPlaybookAction(form({ projectId: "p-recursive-core", name: "", ownedPaths: "../secret-path", cron: "zzz", triggerKind: "cron" })));
    expect(address.pathname).toBe("/playbooks/new");
    expect(address.searchParams.get("error")).toMatch(/^[a-z_]+(,[a-z_]+)+$/);
    expect(address.href).not.toContain("secret-path");

    const playbook = makePlaybook();
    const updated = await addressOf(updatePlaybookAction(form({ playbookId: playbook.id, name: "" })));
    expect(updated.searchParams.get("error")).toContain("name_required");
  });

  it("redirects a refused decision with a code for each problem", async () => {
    const { proposal } = pendingProposal({ field: "budget", value: { maxBudgetUsd: 999, maxTurns: 0, timeoutMinutes: 5 } });
    expect(await codesOf(approvePlaybookProposalAction(form({ proposalId: proposal.id })))).toEqual(["budget_range", "turns_range"]);
    expect(await codesOf(rejectPlaybookProposalAction(form({ proposalId: proposal.id, reason: "" })))).toEqual(["reason_required"]);
  });
});

const params = <T,>(value: T) => Promise.resolve(value);

/** The four pages that show playbook and proposal errors, with the given `error` parameter. */
async function playbookPages(error: string | string[]): Promise<string[]> {
  const playbook = makePlaybook({ name: "Rendered" });
  const searchParams = () => params({ error: error as string });
  return Promise.all(
    [
      PipelinePage({ searchParams: searchParams() }),
      PlaybooksPage({ searchParams: searchParams() }),
      NewPlaybookPage({ searchParams: searchParams() }),
      PlaybookDetailPage({ params: params({ playbookId: playbook.id }), searchParams: searchParams() })
    ].map(async (page) => renderToStaticMarkup(await page))
  );
}

const adminPage = async (error: string | string[], tab: "userManagement" | "systemSettings" = "userManagement") =>
  renderToStaticMarkup(await AdminPage({ searchParams: params({ error: error as string, tab }) }));

describe("error sentences on the pages", () => {
  it("shows the sentence of every code, each on its own line, on the pipeline and playbook pages", async () => {
    const sentences = errorSentences(ERROR_CODES.join(","));
    expect(sentences).toHaveLength(ERROR_CODES.length);
    expect(sentences).not.toContain(FALLBACK_ERROR_SENTENCE);
    for (const html of await playbookPages(ERROR_CODES.join(","))) {
      expect(html).toContain('role="alert"');
      for (const sentence of sentences) expect(html).toContain(`<p>${escaped(sentence)}</p>`);
    }
  });

  it("shows each Admin code its own sentence", async () => {
    const sentences = ADMIN_ERROR_CODES.map((code) => adminErrorSentence(code)!);
    expect(new Set(sentences).size).toBe(ADMIN_ERROR_CODES.length);
    expect(sentences).not.toContain(FALLBACK_ERROR_SENTENCE);
    for (const [index, code] of ADMIN_ERROR_CODES.entries()) {
      expect(await adminPage(code)).toContain(escaped(sentences[index]));
    }
  });

  it("shows the agent host message once, on its own tab too", async () => {
    const html = await adminPage("agent_host_unreachable", "systemSettings");
    expect(html.split("The agent host did not answer. Nothing was changed.")).toHaveLength(2);
  });

  it.each([["made-up-text <b>"], ["__proto__"], ["constructor"], [["not_found", "zz-injected"]]])("shows the fallback, never the value, for %s", async (value) => {
    const pages = [...(await playbookPages(value)), await adminPage(value)];
    for (const html of pages) {
      expect(html).toContain(escaped(FALLBACK_ERROR_SENTENCE));
      for (const part of [value].flat()) {
        if (part !== "not_found") expect(html).not.toContain(escaped(part));
      }
      expect(html).not.toContain("Playbook not found.");
    }
  });

  it("shows nothing without an error", async () => {
    for (const html of [...(await playbookPages("")), await adminPage("")]) {
      expect(html).not.toContain('role="alert"');
    }
  });
});
