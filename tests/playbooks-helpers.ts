import { createPlaybook, createProject } from "@/lib/mock-db";
import type { PlaybookInput } from "@/lib/playbooks/validation";

export function makeFactoryProject() {
  return createProject({ name: "Recursive Factory", description: "self", githubOrg: "acme", createdByUserId: "u-admin" });
}

export function playbookInput(overrides: Partial<PlaybookInput> = {}): PlaybookInput {
  return {
    name: "Test playbook",
    description: "",
    category: "monitoring",
    projectId: "p-recursive-core",
    enabled: true,
    trigger: { kind: "manual" },
    agentId: "a-fullstack",
    instructions: "Be brief.",
    promptTemplate: "Project {{project_name}} window {{window_hours}} input {{input}} logs {{app_logs}}",
    collectors: [],
    windowHours: 24,
    budget: { maxBudgetUsd: 0.5, maxTurns: 5, timeoutMinutes: 5 },
    ...overrides
  };
}

export function makePlaybook(overrides: Partial<PlaybookInput> = {}) {
  const result = createPlaybook(playbookInput(overrides));
  if (!result.ok) {
    throw new Error(result.errors.join(" "));
  }
  return result.value;
}
