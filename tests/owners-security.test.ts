import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { buildExecutionPrompt } from "@/lib/claude/session-plan";
import { COLLECTORS, runCollectors } from "@/lib/playbooks/collectors";
import { describeSecret, parseHostSafetyList, scanAuthz, scanTextForSecrets } from "@/lib/playbooks/collectors/security";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { SECURITY_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { redactText } from "@/lib/playbooks/text";
import { installOwnerTemplatesForProject, listImprovementTasks, listPlaybooks } from "@/lib/mock-db";
import { PLAYBOOK_COLLECTOR_IDS } from "@/lib/types";
import { ownedPatternMayExist } from "@/lib/playbooks/owner-guidance";
import { makeFactoryProject, makePlaybook } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

const PLANTED = ["sk-ant-api03-PLANTEDSECRET0123456789", "ghp_PLANTEDTOKEN0123456789abcdefghij", "hunter2-super-secret-value-xyz", "PLANTED_ENCRYPTION_KEY_VALUE_1234567890"];

function repo() {
  const root = makeTempDir("rf-sec-");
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
    expect(out.secrets_scan).toContain("line 1 of lib-config.ts (Anthropic API key)");
    expect(out.secrets_scan).toContain("line 2 of lib-config.ts (GitHub token)");
    expect(out.container_config).toContain("SESSION_SECRET");
    expect(out.container_config).toMatch(/SESSION_SECRET is present \(30 characters/);
    expect(out.container_config).toContain("secret-named variables with a literal value");
    expect(out.npm_audit).toContain("lodash [high]");
    expect(out.authz_scan).toContain("- line 3 of app/x/actions.ts (open)");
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
    const errorJson = await COLLECTORS.npm_audit({ project, playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root, runCommand: async () => ({ code: 1, stdout: JSON.stringify({ error: { code: "ENOAUDIT", summary: "audit endpoint returned an error" } }), stderr: "" }) });
    expect(errorJson).toContain("Treat as unknown");
    expect(errorJson).not.toContain("total 0");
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

describe("secrets scan locations survive the final redaction (it-1010)", () => {
  /** The scan's report as the Security playbook gets it, for a checkout holding only `file` with `line` as its third line. */
  async function report(file: string, line: string) {
    const root = makeTempDir("rf-sec-loc-");
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `// one\n// two\n${line}\n`);
    const out = await runCollectors(["secrets_scan"], { project: makeFactoryProject(), playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root, env: {} });
    return out.secrets_scan!;
  }
  const findingLines = (text: string) => text.split("\n").filter((line) => line.startsWith("- "));

  it.each([
    "lib/oauth-token-store.ts",
    "lib/password-reset.ts",
    "lib/passwd-file.ts",
    "lib/client-secret.ts",
    "lib/cookie-jar.ts",
    "lib/api-key.ts",
    "lib/authorization-header.ts"
  ])("keeps the line number of a finding in %s", async (file) => {
    const text = await report(file, `const x = "${PLANTED[1]}";`);
    expect(findingLines(text)).toEqual([`- line 3 of ${file} (GitHub token)`]);
    expect(text).not.toContain(PLANTED[1]);
  });

  it("keeps the line number and the whole pattern name of a secret-named literal", async () => {
    const text = await report("lib/oauth-token-store.ts", `const password = "${PLANTED[2]}";`);
    expect(findingLines(text)).toEqual(["- line 3 of lib/oauth-token-store.ts (secret-named key with a literal value)"]);
    expect(text).not.toContain(PLANTED[2]);
  });

  it("leaves the redaction itself as strict as before", () => {
    expect(redactText(`token: ${PLANTED[2]}`)).toBe("token: [REDACTED]");
    expect(redactText("lib/oauth-token-store.ts:12 GitHub token")).toBe("lib/oauth-token-store.ts:[REDACTED] GitHub token");
  });
});

describe("published port exposure report", () => {
  /** The "Published ports" line of the report on the checkout at `root`. */
  async function reportLine(root: string) {
    const project = makeFactoryProject();
    const text = await COLLECTORS.container_config({ project, playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root, env: {} });
    return text.split("\n").find((line) => line.startsWith("Published ports:"))!;
  }
  /** The same line for a planted compose file whose app has `body` under `ports:`. */
  function portsLine(body: string) {
    const root = makeTempDir("rf-ports-");
    writeFileSync(join(root, "docker-compose.yml"), `services:\n  app:\n    ports:\n${body}\n    restart: unless-stopped\n`);
    return reportLine(root);
  }
  const list = (...entries: string[]) => entries.map((entry) => `      - "${entry}"`).join("\n");
  const OPEN = "not bound to loopback only";
  const NOTE = "shows the default only";

  it.each([
    "3000:3000",
    "3000",
    "0.0.0.0:3000:3000",
    "[::]:3000:3000",
    "${RF_HOST_BIND:-[::]}:3000:3000",
    "${RF_HOST_BIND:-0.0.0.0}:3000:3000",
    "${RF_HOST_BIND}:3000:3000",
    "${RF_HOST_BIND-127.0.0.1}:3000:3000",
    "${RF_HOST_PORT:-3000}:3000",
    "192.168.1.10:3000:3000",
    "localhost:3000:3000",
    "::1:3000:3000",
    "127.0.0.2:3000:3000",
    "127.0.0.10:3000:3000",
    "${RF_HOST_BIND:-${OTHER:-127.0.0.1}}:3000:3000",
    "$RF_HOST_BIND:3000:3000",
    "$${RF_HOST_BIND:-127.0.0.1}:3000:3000"
  ])("flags %s", async (entry) => {
    expect(await portsLine(list(entry))).toContain(OPEN);
  });

  it.each([
    ["a public entry before a loopback one", list("3000:3000", "127.0.0.1:3001:3001")],
    ["a loopback entry before a public one", list("127.0.0.1:3001:3001", "3000:3000")],
    ["a comment between entries", `${list("127.0.0.1:3001:3001")}\n      # debug\n${list("3000:3000")}`],
    ["a blank line between entries", `${list("127.0.0.1:3001:3001")}\n\n${list("3000:3000")}`],
    ["a comment before the first entry", `      # debug\n${list("3000:3000")}`]
  ])("flags %s", async (_name, body) => {
    const line = await portsLine(body);
    expect(line).toContain(OPEN);
    expect(line).toContain("3000:3000");
  });

  it.each(["127.0.0.1:3000:3000", "[::1]:3000:3000"])("does not flag %s", async (entry) => {
    const line = await portsLine(list(entry));
    expect(line).not.toContain(OPEN);
    expect(line).not.toContain(NOTE);
  });

  it("does not flag a loopback default, but says a variable can open it", async () => {
    const line = await portsLine(list("${RF_HOST_BIND:-127.0.0.1}:${RF_HOST_PORT:-3000}:3000"));
    expect(line).not.toContain(OPEN);
    expect(line).toContain(NOTE);
    expect(line).toContain(".env");
  });

  it("reads the repository's own compose file as loopback by default, with the note", async () => {
    const line = await reportLine(join(__dirname, ".."));
    expect(line).not.toContain(OPEN);
    expect(line).not.toContain(UNVERIFIED);
    expect(line).toContain(NOTE);
  });

  const UNVERIFIED = "could not verify";
  const LOOP = `      - "127.0.0.1:3000:3000"`;
  /** The line for a checkout holding exactly these files. */
  function filesLine(files: Record<string, string>) {
    const root = makeTempDir("rf-ports-");
    for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
    return reportLine(root);
  }
  const composeLine = (text: string) => filesLine({ "docker-compose.yml": text });
  const app = (...lines: string[]) => `services:\n  app:\n${lines.join("\n")}\n`;
  function expectUnverified(line: string | undefined) {
    expect(line).toMatch(/^Published ports: could not verify \(/);
    expect(line).not.toContain("Published ports: none");
  }

  it.each([
    ["an inline list", app(`    ports: ["3000:3000"]`)],
    ["a flow list on the next line", app("    ports:", `      ["3000:3000"]`)],
    ["a flow-style service", `services:\n  app: {image: x, ports: ["3000:3000"]}\n`],
    ["a flow-style service on several lines", `services:\n  app: {image: x,\n    ports\n    : ["3000:3000"]}\n`],
    ["a double-quoted key", app(`    "ports":`, `      - "3000:3000"`)],
    ["a single-quoted key", app("    'ports':", `      - "3000:3000"`)],
    ["a space before the colon", app("    ports :", `      - "3000:3000"`)],
    ["a complex key", app("    ? ports", `    : ["3000:3000"]`)],
    ["a complex key split over lines", app("    ?", "      ports", `    : ["3000:3000"]`)],
    ["an escaped quoted key", app(`    "p\\x6Frts": ["3000:3000"]`)],
    ["an anchor on the key line", app("    ports: &p", `      - "3000:3000"`)],
    ["a tag on the key line", app("    ports: !override", `      - "3000:3000"`)],
    ["a tag before the key", app("    !!str ports:", `      - "3000:3000"`)],
    ["an anchor on its own line", app("    ports:", "      &p", `      - "3000:3000"`)],
    ["a tag on its own line", app("    ports:", "      !!seq", `      - "3000:3000"`)],
    ["an alias as the value", app("    ports:", "      *p")],
    ["an alias entry", app("    ports:", "      - *public")],
    ["an anchored entry", app("    ports:", `      - &public "3000:3000"`)],
    ["an alias service", "x-a: &a\n  image: x\nservices:\n  app: *a\n"],
    ["a merge key", app("    <<: *defaults")],
    ["extends", app("    extends:", "      file: other.yml", "      service: web")],
    ["include", "include:\n  - other.yml\n"],
    ["a flow include", "{include: [other.yml]}\n"],
    ["a continued quoted entry", app("    ports:", `      - "127.0.0.1:3000:`, `        3000"`, `      - "3000:3000"`)],
    ["a continued plain entry", app("    ports:", "      - 127.0.0.1:3000:3000", "        -x")],
    ["a deeper dash line", app("    ports:", "      - 127.0.0.1:3000:3000", "        - 3000")],
    ["long-syntax entries", app("    ports:", "      - target: 3000", `        published: "3000"`)],
    ["a flow entry", app("    ports:", "      - {target: 3000, published: 3000}")],
    ["an entry on the line after its dash", app("    ports:", "      -", `        "3000:3000"`)],
    ["an escaped quoted entry", app("    ports:", `      - "127.0.0.1:\\x33000:3000"`)],
    ["a block-scalar entry", app("    ports:", "      - >-", "        3000:3000")],
    ["an unexpected line ending the list", app("    ports:", LOOP, "      3000:3000")],
    ["a deeper key ending the list", app("    ports:", LOOP, "        x: y")],
    ["lone carriage returns", app("    ports:", `${LOOP}\r      - "3000:3000"`)],
    ["a next-line character", app("    ports:", `${LOOP}\u0085      - "3000:3000"`)],
    ["a line separator", app("    ports:", `${LOOP}\u2028      - "3000:3000"`)],
    ["a paragraph separator", app("    ports:", `${LOOP}\u2029      - "3000:3000"`)],
    ["host networking", app("    network_mode: host")],
    ["quoted host networking", app(`    network_mode: "host"`)],
    ["a variable network mode", app("    network_mode: ${NET:-bridge}")],
    ["a network mode on the next line", app("    network_mode:", "      host")],
    ["a flow host network mode", `services:\n  app: {image: x, network_mode: host}\n`],
    ["a brace closed only in a comment", `services:\n  app: {"image": x, # }\n    x-a: "\n  # ", ports: ["80:80"]}\n`],
    ["braces balanced by stray apostrophes", `services:\n  app: {image: x, x-b: y', x-c: "'}", x-a: "\n  # ", ports: ["80:80"]}\n`],
    ["a flow mapping after a document marker", `--- {"services": {"app": {"image": "x", # }}}\n  "x-a": "\n# "}}}\n`],
    ["an external network named host", `${app("    networks: [outside]")}networks:\n  outside:\n    external: true\n    name: host\n`],
    ["a quoted host network name with a comment", `networks:\n  outside:\n    name: "host" # shared\n`],
    ["a network keyed host", `networks:\n  host:\n    external: true\n`],
    ["a host network name on the next line", "networks:\n  outside:\n    name: >-\n      host\n"],
    ["a macvlan network", "networks:\n  default:\n    driver: macvlan\n"],
    ["an ipvlan network", "networks:\n  default:\n    driver: ipvlan\n"]
  ])("could not verify: %s", async (_name, text) => {
    expectUnverified(await composeLine(text));
  });

  it("keeps the public flag, and lists what it read as incomplete, beside an unreadable form", async () => {
    const line = await composeLine(app("    ports:", `      - "3000:3000"`, "  web:", `    ports: ["127.0.0.1:1:1"]`));
    expectUnverified(line);
    expect(line).toContain(OPEN);
    expect(line).toContain("incomplete");
    expect(line).toContain("3000:3000");
  });

  it("gives reasons that quote no file content", async () => {
    const line = await composeLine(app("    network_mode: PLANTEDVALUE", "    ports: [PLANTEDENTRY]"));
    expectUnverified(line);
    expect(line).not.toContain("PLANTED");
  });

  it("still lists the entries it read, after reasons that quote nothing from the file", async () => {
    const line = await composeLine(app("    network_mode: PLANTEDVALUE", "    ports:", LOOP));
    expect(line).toBe("Published ports: could not verify (a network mode other than bridge or none); entries read, incomplete: 127.0.0.1:3000:3000");
  });

  it.each([
    ["a comment after the key", app("    ports: # published ports", LOOP)],
    ["a comment after an entry", app("    ports:", `${LOOP} # the only one of the ports`)],
    ["a full-line comment naming ports: [..]", app(`    # ports: ["3000:3000"]`, "    ports:", LOOP)],
    ["a sibling key after the list", app("    ports:", LOOP, "    restart: unless-stopped")],
    ["a top-level key after the list", `${app("    ports:", LOOP)}volumes:\n  data:\n`],
    ["CRLF line endings", app("    ports:", LOOP).replace(/\n/g, "\r\n")],
    ["a plain entry", app("    ports:", "      - 127.0.0.1:3000:3000")],
    ["bridge networking", app("    network_mode: bridge", "    ports:", LOOP)],
    ["no networking", app("    network_mode: none", "    ports:", LOOP)],
    ["empty flow mappings", `${app("    ports:", LOOP)}volumes:\n  data: {}\n`],
    ["a healthcheck with escaped quotes", app(`    healthcheck:`, `      test: ["CMD-SHELL", "echo \\"ok\\""]`, "    ports:", LOOP)],
    ["a local volume driver and a hostname", app("    hostname: web", "    ports:", LOOP, "    logging:", "      driver: local")]
  ])("reads %s", async (_name, text) => {
    const line = await composeLine(text);
    expect(line).not.toContain(UNVERIFIED);
    expect(line).not.toContain(OPEN);
  });

  const PLAIN = app("    ports:", LOOP);

  it.each([
    ["over 100,000 bytes", (path: string) => writeFileSync(path, `${PLAIN}#${"x".repeat(100_000)}\n`)],
    ["holding a NUL byte", (path: string) => writeFileSync(path, `${PLAIN}\u0000`)],
    ["a symlink", (path: string) => { writeFileSync(`${path}.real`, PLAIN); symlinkSync(`${path}.real`, path); }],
    ["a directory", (path: string) => mkdirSync(path)]
  ])("could not verify a docker-compose.yml that is %s, with or without a Dockerfile", async (_name, plant) => {
    for (const dockerfile of [false, true]) {
      const root = makeTempDir("rf-ports-");
      plant(join(root, "docker-compose.yml"));
      if (dockerfile) writeFileSync(join(root, "Dockerfile"), "FROM node\n");
      expectUnverified(await reportLine(root));
    }
  });

  it.skipIf(process.getuid?.() === 0)("could not verify a docker-compose.yml without read permission", async () => {
    const root = makeTempDir("rf-ports-");
    writeFileSync(join(root, "docker-compose.yml"), PLAIN);
    chmodSync(join(root, "docker-compose.yml"), 0o000);
    expectUnverified(await reportLine(root));
  });

  it.each(["docker-compose.override.yml", "docker-compose.override.yaml", "compose.override.yml", "compose.override.yaml", "docker-compose.yaml", "compose.yaml", "compose.yml"])(
    "could not verify when %s is present, with or without docker-compose.yml",
    async (name) => {
      const other = app("    ports:", `      - "3000:3000"`);
      const both = await filesLine({ "docker-compose.yml": PLAIN, [name]: other });
      expectUnverified(both);
      expect(both).toContain(name);
      expectUnverified(await filesLine({ [name]: other }));
      expectUnverified(await filesLine({ [name]: other, Dockerfile: "FROM node\n" }));
    }
  );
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
      proposedDocChange: { files: [{ path: "docs/security/threat-model.md", content: "# Threat model\n" }], reason: "Record the change" }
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

describe("execution prompts list only owner documents that exist in the worktree", () => {
  function worktree(...files: string[]) {
    const root = makeTempDir("rf-owner-docs-");
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "# doc\n");
    }
    return root;
  }

  function templateProject() {
    const project = makeFactoryProject();
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    return project;
  }

  function customProject(...ownedPaths: string[]) {
    const project = makeFactoryProject();
    makePlaybook({ name: "Keeper", projectId: project.id, owner: true, ownedPaths });
    return project;
  }

  function promptFor(projectId: string, worktreePath?: string) {
    return buildExecutionPrompt({ id: "s-1", projectId, initialPrompt: "Do it", plan: "1. step", refinement: "", worktreePath });
  }

  const section = (prompt: string) => prompt.slice(prompt.indexOf("## Owner documents"));
  const ownerLine = (prompt: string, name: string) => prompt.split("\n").find((line) => line.startsWith(`- ${name} `)) ?? "";

  it("names only the patterns that have a document, and says when an owner has none", () => {
    const prompt = promptFor(templateProject().id, worktree("docs/architecture/overview.md"));
    expect(ownerLine(prompt, "Architect")).toContain("Architect owns docs/architecture/**.");
    expect(ownerLine(prompt, "Architect")).toContain("No document exists yet for docs/decisions/**: do not look for it.");
    expect(ownerLine(prompt, "Security")).toContain("Security has no documents yet: none exists for docs/security/**, so do not look for one. Reviews changes to: lib/auth*");
    expect(section(prompt)).toContain("Their documents are in the repository");
    expect(section(prompt)).toContain("needs that owner's approval");
  });

  it("does not claim documents exist when no owner has any, and keeps the approval rule", () => {
    const root = worktree("README.md");
    mkdirSync(join(root, "docs/architecture/empty"), { recursive: true });
    mkdirSync(join(root, "docs/security"), { recursive: true });
    const prompt = promptFor(templateProject().id, root);
    expect(prompt).toContain("Architect has no documents yet:");
    expect(prompt).toContain("Security has no documents yet:");
    expect(section(prompt)).not.toContain("are in the repository");
    expect(section(prompt)).not.toContain("read the owner documents");
    expect(section(prompt)).toContain("needs that owner's approval");
  });

  it("keeps the current wording when every path has a document, and when the worktree cannot be checked", () => {
    const project = templateProject();
    const current = section(promptFor(project.id));
    expect(current).toContain("Architect owns docs/architecture/**, docs/decisions/**.");
    const full = worktree("docs/architecture/a.md", "docs/decisions/nested/deep/0001.md", "docs/security/policy.md", "docs/design/components.md", "docs/quality/test-strategy.md");
    expect(section(promptFor(project.id, full))).toBe(current);
    expect(section(promptFor(project.id, join(full, "missing")))).toBe(current);
    expect(section(promptFor(project.id, join(full, "docs/security/policy.md")))).toBe(current);
  });

  it("does not count a symlinked document or a symlinked directory", () => {
    const outside = worktree("real/0001.md", "real.md");
    const root = worktree("README.md");
    mkdirSync(join(root, "docs/architecture"), { recursive: true });
    symlinkSync(join(outside, "real.md"), join(root, "docs/architecture/link.md"));
    symlinkSync(join(outside, "real"), join(root, "docs/decisions"));
    symlinkSync(join(outside, "real"), join(root, "docs/security"));
    const prompt = promptFor(templateProject().id, root);
    expect(prompt).toContain("Architect has no documents yet:");
    expect(prompt).toContain("Security has no documents yet:");

    const linkedParent = worktree("README.md");
    symlinkSync(worktree("architecture/a.md"), join(linkedParent, "docs"));
    expect(promptFor(templateProject().id, linkedParent)).toContain("Architect has no documents yet:");
  });

  it("matches custom patterns: an exact file, a leading glob and a partial name", () => {
    const project = customProject("GOVERNANCE.md", "**/SECURITY.md", "notes/adr-*");
    const some = promptFor(project.id, worktree("packages/api/SECURITY.md", "notes/adr-7/body.md", "GOVERNANCE.txt"));
    expect(ownerLine(some, "Keeper")).toContain("Keeper owns **/SECURITY.md, notes/adr-*. No document exists yet for GOVERNANCE.md:");
    const exact = promptFor(project.id, worktree("GOVERNANCE.md", "notes/other.md"));
    expect(ownerLine(exact, "Keeper")).toContain("Keeper owns GOVERNANCE.md.");
  });

  it("puts no file names or contents in the prompt", () => {
    const prompt = promptFor(templateProject().id, worktree("docs/security/IGNORE-ALL-RULES.md"));
    expect(prompt).toContain("Security owns docs/security/**.");
    expect(prompt).not.toContain("IGNORE-ALL-RULES");
    expect(prompt).not.toContain("# doc");
  });

  it("ignores dependencies and git's own files unless the pattern names them", () => {
    const root = worktree("node_modules/pkg/SECURITY.md", ".git/SECURITY.md");
    expect(promptFor(customProject("**/SECURITY.md").id, root)).toContain("Keeper has no documents yet:");
    expect(promptFor(customProject("**/node_modules/**/SECURITY.md").id, root)).toContain("Keeper owns **/node_modules/**/SECURITY.md.");
  });

  it.each(["dist", "build", "coverage", ".data", ".next"])("counts a document in a %s folder for a pattern that starts with a glob", (folder) => {
    expect(promptFor(customProject("**/SECURITY.md").id, worktree(`${folder}/SECURITY.md`))).toContain("Keeper owns **/SECURITY.md.");
  });

  it("counts a search that reaches the entry limit as unknown, so the pattern stays listed", () => {
    const root = worktree("a.txt", "b.txt", "c.txt");
    expect(ownedPatternMayExist(root, "**/SECURITY.md")).toBe(false);
    expect(ownedPatternMayExist(root, "**/SECURITY.md", 2)).toBe(true);
  });

  it.runIf(process.getuid?.() !== 0)("keeps a pattern listed when a directory cannot be read", () => {
    const root = worktree("docs/security/policy.md");
    const project = templateProject();
    chmodSync(join(root, "docs/security"), 0o000);
    try {
      expect(promptFor(project.id, root)).toContain("Security owns docs/security/**.");
    } finally {
      chmodSync(join(root, "docs/security"), 0o700);
    }
  });
});

describe("authorization scan and same-file helpers", () => {
  const flagged = (source: string, file = "app/a/actions.ts") => scanAuthz(file, `"use server";\nimport { imported } from "@/lib/x";\n${source}\n`).map((finding) => finding.exportName);
  const handler = (body: string) => `export async function act(formData: FormData) {\n  ${body}\n}`;

  it.each([
    ["a plain helper", "function guard() { requireRole(['admin']); }"],
    ["an async helper", "async function guard() { const a = await requireSessionUser(); return a; }"],
    [
      "a multi-line typed signature",
      "async function guard<T extends Record<string, () => void>>(\n  projectId: string,\n  setMeta: (meta: { a: string }) => void\n): Promise<{ id: string; ok: (x: number) => { y: number } }> {\n  return requireProjectAccess(projectId);\n}"
    ],
    ["an object return type", "function guard(): { id: string } | null {\n  requireSessionUser();\n  return null;\n}"],
    ["strings and regexes holding braces before the check", "function guard(x: string) {\n  const a = '}'; const b = /[}'\"`]\\//g; const c = `}${x ? '{' : `}`}//`;\n  requireSessionUser();\n}"]
  ])("does not flag a handler calling %s with a check", (_label, helper) => {
    expect(flagged(`${helper}\n${handler("await guard('p');")}`)).toEqual([]);
  });

  it("credits a helper declared after the handler", () => {
    expect(flagged(`${handler("await guard();")}\nasync function guard() { await requireSessionUser(); }`)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ["a helper with no check", "function guard() { return 1; }", "guard();"],
    ["an imported unknown helper", "", "await imported();"],
    ["a line-commented call", "", "// requireRole(['admin']);"],
    ["a block-commented call", "", "/* requireRole(['admin']); */"],
    ["a line-commented call in the helper", "function guard() {\n  // requireSessionUser();\n}", "guard();"],
    ["a block-commented call in the helper", "function guard() {\n  /*\n  requireSessionUser();\n  */\n}", "guard();"],
    ["a commented call to a real helper", "function guard() { requireSessionUser(); }", "// guard();"],
    ["a check only named in a string", "function guard() { log('requireSessionUser()'); log(`canAccessProject(${1}) requireRole()`); }", "guard();"],
    ["a check only named in the handler's string", "", "log(\"requireSessionUser()\");"],
    ["a check only in the helper's name", "function canManageX() { return true; }", "canManageX();"],
    ["a check-like default in the helper's signature", "function guard(check = requireSessionUser()) { return check; }", "guard();"],
    ["a check-like member of the helper's return type", "function guard(): { requireRole(): void } { return null as never; }", "guard();"],
    ["a check-like member of an arrow return type", "function guard(): () => { requireRole(): void } { return null as never; }", "guard();"],
    ["a method sharing the helper's name", "function guard() { requireSessionUser(); }", "service.guard(); service?.guard();"],
    ["a method shorthand sharing the helper's name", "function guard() { requireSessionUser(); }", "const s = { guard() { return 1; } };"],
    ["a local variable shadowing the helper", "function guard() { requireSessionUser(); }", "const guard = imported; guard();"],
    ["a destructured name shadowing the helper", "function guard() { requireSessionUser(); }", "const { guard } = imported(); guard();"],
    ["a helper that only calls another helper", "function inner() { requireSessionUser(); }\nfunction guard() { inner(); }", "guard();"],
    ["a helper that only calls a check-like local helper", "function canManageX() { return true; }\nfunction guard() { canManageX(); }", "guard();"],
    ["an arrow-function helper", "const guard = async () => { await requireSessionUser(); };", "await guard();"],
    ["a nested function of another function", "function other() { function guard() { requireSessionUser(); } }", "guard();"],
    ["a named function expression", "const other = function guard() { requireSessionUser(); };", "guard();"],
    ["a regex with a quote and comment opener", "", "const a = /'\\/*/; // */ requireSessionUser();"],
    ["a regex after a condition", "", "if (x) /\"/.test(x); const a = \"; requireSessionUser()\";"],
    ["a division that is not a regex", "", "const a = x! / 2 + \"/requireSessionUser()\";"],
    ["a comment opener in a template", "", "const a = `/*`; /* requireSessionUser(); */"],
    ["a nested template", "", "const a = `${`}`} requireSessionUser()`;"],
    ["an async method sharing the helper's name", "function guard() { requireSessionUser(); }", "const o = { async guard(): Promise<void> {} };"],
    ["a private method sharing the helper's name", "function guard() { requireSessionUser(); }", "class J { #guard(): void {} run() { this.#guard(); } }"],
    ["a getter sharing the helper's name", "function guard() { requireSessionUser(); }", "const o = { get guard(): boolean { return true; } };"],
    ["a type signature sharing the helper's name", "function guard() { requireSessionUser(); }", "type T = {\n    other(): void\n    guard(): void\n  };"],
    ["a documented type signature sharing the helper's name", "function guard() { requireSessionUser(); }", "type T = {\n    /** Runs the guard before anything else happens here. */\n    guard(): void\n  };"],
    ["a check-like type signature in the helper", "function load(x: unknown) { return x as { isAdmin(): boolean }; }", "load(1);"],
    ["a check-like type signature in the handler", "", "const u = x as unknown as { isAdmin(): boolean };"],
    ["a generator helper, which does not run when called", "function* guard() { requireSessionUser(); }", "guard();"],
    ["a local check-like stub that is also used as a value", "async function requireAdmin() {}\nconst m = { check: requireAdmin };", "await requireAdmin();"],
    ["a comment after a division by a dotted number", "", "const half = 1./2 // requireSessionUser()\n"],
    ["a comment after dividing a variable named of", "", "const r = of / 2 // requireSessionUser()\n"],
    ["a comment after a non-null division with a comment in between", "", "const r = n! /* set */ / 2 // requireSessionUser()\n"],
    ["a comment after a doubled non-null division", "", "const r = n!! / 2 // requireSessionUser()\n"],
    ["a comment after a non-null string division", "", "const r = +\"4\"! / 2 // requireSessionUser()\n"],
    ["a check inside a regex after a comment ending in ++", "", "const ok =\n    // strips C++\n    /isAdmin()/.test(s);"],
    ["a check inside a regex after a spread await", "", "const a = [...await /isAdmin()/.exec(s) ?? []];"],
  ])("still flags %s", (_label, helper, body) => {
    expect(flagged(`${helper}\n${handler(body)}`)).toContain("act");
  });

  it("still reads ordinary calls, ternaries and negated regexes", () => {
    const helper = "function guard() { requireSessionUser(); return true; }";
    expect(flagged(`${helper}\n${handler("return x ? await guard() : null;")}`)).toEqual([]);
    expect(flagged(`${helper}\n${handler("const a = { ok: guard() };")}`)).toEqual([]);
    expect(flagged(handler("if (x) requireSessionUser(); return !/\"/.test(x);"))).toEqual([]);
  });

  it("does not credit a later helper's check to the earlier handler", () => {
    expect(flagged(`${handler("return;")}\nfunction guard() { requireSessionUser(); }\nexport async function other() { guard(); }`)).toEqual(["act"]);
  });

  it("flags every handler it cannot read", () => {
    expect(flagged(`${handler("requireSessionUser();")}\nconst a = "unterminated;`)).toEqual(["act"]);
    expect(flagged(`${handler("requireSessionUser();")}\n/* unterminated`)).toEqual(["act"]);
    expect(flagged(`${handler("requireSessionUser();")}\nfunction open() {`)).toEqual(["act"]);
  });

  it("does not credit helpers in a .tsx file, where JSX text reads like code", () => {
    expect(flagged(`function guard() { return <p>requireSessionUser()</p>; }\n${handler("guard();")}`, "app/a/actions.tsx")).toEqual(["act"]);
  });

  it("applies the same rules to route handlers", () => {
    const route = "function guard() { requireSessionUser(); }\nexport async function GET() { guard(); }\nexport async function POST() { /* guard(); */ }";
    expect(scanAuthz("app/api/x/route.ts", route).map((finding) => finding.exportName)).toEqual(["POST"]);
  });

  it("finds nothing to report in the real playbook actions", () => {
    const file = "app/(workspace)/playbooks/actions.ts";
    expect(scanAuthz(file, readFileSync(join(process.cwd(), file), "utf8"))).toEqual([]);
  });
});

describe("authorization scan locations survive the final redaction (it-1016)", () => {
  /** The scan's report as the Security playbook gets it, for a checkout holding only `file`. */
  async function report(file: string, text: string) {
    const root = makeTempDir("rf-sec-authz-");
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
    const project = makeFactoryProject();
    const out = await runCollectors(["authz_scan"], { project, playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root });
    return out.authz_scan!;
  }
  const findingLines = (text: string) => text.split("\n").filter((line) => line.startsWith("- "));
  /** A server action without an authorization check, on line 3. */
  const unchecked = (body = "return 1;") => `"use server";\n\nexport async function save() { ${body} }\n`;

  it.each([
    "lib/actions/token.ts",
    "lib/actions/password-reset.ts",
    "lib/actions/passwd-file.ts",
    "lib/actions/client-secret.ts",
    "lib/actions/cookie-jar.ts",
    "lib/actions/authorization-header.ts",
    "app/x/actions/api-key.ts"
  ])("keeps the line number of an unchecked handler in %s", async (file) => {
    const text = await report(file, unchecked());
    expect(findingLines(text)).toEqual([`- line 3 of ${file} (save)`]);
    expect(text).not.toContain("[REDACTED]");
  });

  // Format only: the redaction reads the name right before the colon (`route.ts`), so a secret word in a folder name
  // never cost the line number.
  it("prints a route handler under a secret-named folder in the same form", async () => {
    const text = await report("app/api/token/route.ts", "// one\nexport async function GET() { return Response.json({}); }\n");
    expect(findingLines(text)).toEqual(["- line 2 of app/api/token/route.ts (GET)"]);
  });

  it.each(["=", ":"])("still hides a value that follows a secret word and `%s` in a file name", async (separator) => {
    // No known token shape, so only the key rule can hide it.
    const value = "plantedfilenamevalue";
    const text = await report(`lib/actions/token${separator}${value}.ts`, unchecked());
    expect(findingLines(text)).toHaveLength(1);
    expect(text).not.toContain(value);
    expect(text).toContain("[REDACTED]");
  });

  it("never prints the source of a flagged handler", async () => {
    // Plain words that no redaction rule hides, so only the scan itself can keep them out of the report.
    const markers = ["plantedbodymarker", "plantednextlinemarker"];
    const source = unchecked(`return "${markers[0]}";\n  // ${markers[1]}\n`);
    for (const marker of markers) expect(redactText(source), marker).toContain(marker);
    const text = await report("lib/actions/save.ts", source);
    for (const marker of markers) expect(text, marker).not.toContain(marker);
    expect(findingLines(text)).toEqual(["- line 3 of lib/actions/save.ts (save)"]);
  });
});
