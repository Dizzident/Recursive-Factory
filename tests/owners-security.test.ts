import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildExecutionPrompt } from "@/lib/claude/session-plan";
import { COLLECTORS, runCollectors } from "@/lib/playbooks/collectors";
import { describeSecret, parseHostSafetyList, scanAuthz, scanTextForSecrets } from "@/lib/playbooks/collectors/security";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { SECURITY_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { installOwnerTemplatesForProject, listImprovementTasks, listPlaybooks } from "@/lib/mock-db";
import { PLAYBOOK_COLLECTOR_IDS } from "@/lib/types";
import { makeFactoryProject } from "./playbooks-helpers";

const PLANTED = ["sk-ant-api03-PLANTEDSECRET0123456789", "ghp_PLANTEDTOKEN0123456789abcdefghij", "hunter2-super-secret-value-xyz", "PLANTED_ENCRYPTION_KEY_VALUE_1234567890"];

function repo() {
  const root = mkdtempSync(join(tmpdir(), "rf-sec-"));
  mkdirSync(join(root, "app/x"), { recursive: true });
  mkdirSync(join(root, "app/api/open"), { recursive: true });
  mkdirSync(join(root, "docs/security"), { recursive: true });
  mkdirSync(join(root, ".claude"), { recursive: true });
  writeFileSync(join(root, "lib-config.ts"), `const key = "${PLANTED[0]}";\nconst gh = "${PLANTED[1]}";\nconst ok = process.env.SESSION_SECRET;\n`);
  writeFileSync(join(root, "app/x/actions.ts"), `"use server";\nexport async function safe() { await requireRole(["admin"]); }\nexport async function open() { return 1; }\n`);
  writeFileSync(join(root, "app/api/open/route.ts"), `export async function GET() { return Response.json({}); }\n`);
  writeFileSync(join(root, "docker-compose.yml"), `services:\n  app:\n    environment:\n      SESSION_SECRET: \${SESSION_SECRET:?set it}\n      APP_ENCRYPTION_KEY: ${PLANTED[3]}\n    ports:\n      - "3000:3000"\n`);
  writeFileSync(join(root, "Dockerfile"), "FROM node\nUSER app\n");
  writeFileSync(join(root, "docs/security/host-safety-list.md"), "# Host\n- `rm -rf /` never\n- `ssh` keys\n");
  writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(*)"], deny: ["Bash(rm *)"], defaultMode: "bypassPermissions" } }));
  writeFileSync(join(root, "package-lock.json"), "{}");
  return root;
}

describe("security collectors never expose secret values", () => {
  it("report locations, presence, length and age only", async () => {
    const root = repo();
    const project = makeFactoryProject();
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    const playbook = listPlaybooks({ projectIds: [project.id] }).find((p) => p.name === "Security")!;
    const env = { SESSION_SECRET: PLANTED[2], APP_ENCRYPTION_KEY: PLANTED[3], RF_STRICT_PROJECT_USERS: "1" };
    const audit = JSON.stringify({ metadata: { vulnerabilities: { high: 1, low: 0, total: 1 } }, vulnerabilities: { lodash: { severity: "high", isDirect: true, via: [{ title: "Prototype pollution" }], fixAvailable: true } } });
    const out = await runCollectors(SECURITY_TEMPLATE.collectors, { project, playbook, now: new Date("2026-12-21T00:00:00Z"), repoRoot: root, env, runCommand: async () => ({ code: 1, stdout: audit, stderr: "" }) });
    const all = Object.values(out).join("\n");
    for (const secret of PLANTED) expect(all, secret).not.toContain(secret);
    expect(out.secrets_scan).toMatch(/lib-config\.ts:1 .*(key|token|API)/i);
    expect(out.secrets_scan).toContain("lib-config.ts:2");
    expect(out.container_config).toContain("SESSION_SECRET");
    expect(out.container_config).toMatch(/SESSION_SECRET is present \(30 characters/);
    expect(out.container_config).toContain("secret-named variables with a literal value");
    expect(out.npm_audit).toContain("lodash [high]");
    expect(out.authz_scan).toContain("app/x/actions.ts:3 open");
    expect(out.authz_scan).toContain("app/api/open/route.ts");
    expect(out.authz_scan).not.toContain("safe");
    expect(out.claude_permissions).toContain("WIDE");
    expect(out.host_safety).toContain("rm -rf /");
    expect(out.host_safety).toMatch(/`?rm -rf \/`? never: enforced by a deny rule/);
    expect(out.host_safety).toContain("`ssh` keys: documented only");
  });

  it("degrades to an unknown, not a clean bill, when npm audit is offline", async () => {
    const root = repo();
    const project = makeFactoryProject();
    const text = await COLLECTORS.npm_audit({ project, playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root, runCommand: async () => ({ code: 1, stdout: "", stderr: "ENOTFOUND registry.npmjs.org" }) });
    expect(text).toContain("Treat as unknown");
    const down = await COLLECTORS.npm_audit({ project, playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root, runCommand: async () => { throw new Error("spawn npm ENOENT"); } });
    expect(down).toContain("could not run");
  });

  it("describes a secret by presence, length and age, resetting the age when it changes", () => {
    const first = describeSecret("SESSION_SECRET", PLANTED[2], new Date("2026-12-01T00:00:00Z"));
    expect(first).toContain("present (30 characters, unchanged for 0 days");
    expect(describeSecret("SESSION_SECRET", PLANTED[2], new Date("2026-12-11T00:00:00Z"))).toContain("30 characters, unchanged for 10 days");
    expect(describeSecret("SESSION_SECRET", "x".repeat(40), new Date("2026-12-12T00:00:00Z"))).toContain("40 characters, unchanged for 0 days");
    expect(describeSecret("NOPE", undefined, new Date())).toBe("NOPE is NOT SET");
    expect(first).not.toContain(PLANTED[2]);
  });

  it("scans text for token shapes and literals, ignoring placeholders", () => {
    expect(scanTextForSecrets("a.ts", `x = "ghp_${"a".repeat(30)}"`)).toEqual([{ file: "a.ts", line: 1, pattern: "GitHub token" }]);
    expect(scanTextForSecrets("a.ts", 'const apiKey = "process.env.KEY_PLACEHOLDER_1234567"')).toEqual([]);
    expect(scanTextForSecrets("a.ts", 'password = "correct-horse-battery-staple"')).toHaveLength(1);
    expect(scanAuthz("app/a/actions.ts", 'export async function a() { requireProjectAccess(x) }')).toEqual([]);
  });

  it("parses the host safety list", () => {
    expect(parseHostSafetyList("# x\n- `a`\n* b\ntext")).toEqual(["`a`", "b"]);
  });

  it("has every collector id registered", () => {
    for (const id of PLAYBOOK_COLLECTOR_IDS) expect(COLLECTORS[id], id).toBeTypeOf("function");
  });
});

describe("owner findings and execution prompts", () => {
  it("security findings become owner-approved, security-labelled improvement tasks; a doc change becomes a documentation task", () => {
    const project = makeFactoryProject();
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    const playbook = listPlaybooks({ projectIds: [project.id] }).find((p) => p.name === "Security")!;
    const run = { id: "run-1" } as never;
    applyPlaybookReport(playbook, run, {
      summary: "s",
      health: "degraded",
      findings: [{ severity: "warning", title: "Add auth to open action", detail: "d", recommendation: "r", kind: "improvement" }],
      proposedDocChange: { files: [{ path: "docs/security/change-log.md", content: "# Log\n" }], reason: "Record the change" }
    });
    const tasks = listImprovementTasks().filter((t) => t.projectId === project.id);
    expect(tasks.map((t) => t.type).sort()).toEqual(["application_update", "documentation_update"]);
    expect(tasks.every((t) => t.ownerApproved && t.ownerPlaybookId === playbook.id && t.labels?.includes("security"))).toBe(true);
  });

  it("tells session agents to read the owner documents and that owned documents need the owner's approval", () => {
    const project = makeFactoryProject();
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    const prompt = buildExecutionPrompt({ id: "s-1", projectId: project.id, initialPrompt: "Do it", plan: "1. step", refinement: "" });
    expect(prompt).toContain("## Owner documents");
    expect(prompt).toContain("Architect owns docs/architecture/**, docs/decisions/**");
    expect(prompt).toContain("Security owns docs/security/**");
    expect(prompt).toContain("needs that owner's approval");
    const plain = buildExecutionPrompt({ id: "s-1", projectId: "p-unknown", initialPrompt: "Do it", plan: "1. step", refinement: "" });
    expect(plain).not.toContain("Owner documents");
  });
});
