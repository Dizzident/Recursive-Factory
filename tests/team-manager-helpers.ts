import { PROJECT } from "./autonomy-helpers";
import { installOwnerTemplatesForProject, listPlaybooks, createSession, recordAgentTurn, setSessionPlan, transitionSessionStatus, patchSession } from "@/lib/mock-db";
import { TEAM_MANAGER_GATES } from "@/lib/team-manager/gates";
import type { TeamManagerGates } from "@/lib/team-manager/gates";
import { readState, writeState } from "@/lib/team-manager/store";
import type { OperationContext } from "@/lib/team-manager/operations";
import { makeFactoryProject } from "./playbooks-helpers";
import type { Session } from "@/lib/types";

export const FACTORY = "p-recursive-factory";
export const HOUR = 60 * 60_000;
export const later = (hours: number) => new Date(Date.now() + hours * HOUR);

export function installFactory() {
  makeFactoryProject();
  installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
}

export const teamManager = () => listPlaybooks({ projectIds: [FACTORY] }).find((playbook) => playbook.templateKey === "team-manager-owner")!;

export function session(options: { status?: Session["status"]; turn?: "idle" | "working"; dispatched?: string[]; prompt?: string } = {}) {
  const created = createSession({ projectId: FACTORY, userId: "u-admin", agentId: "a-fullstack", initialPrompt: options.prompt ?? "Add a settings toggle" });
  setSessionPlan(created.id, "Steps:\n1. Add the toggle");
  transitionSessionStatus(created.id, (options.status ?? "executing") as "executing");
  if (options.turn === "idle") recordAgentTurn(created.id, { state: "idle", endedAt: new Date().toISOString(), subtype: "success", replyText: "Waiting." });
  if (options.turn === "working") recordAgentTurn(created.id, { state: "working" });
  if (options.dispatched) patchSession(created.id, { dispatchedTaskIds: options.dispatched });
  return created;
}

export function context(options: { gates?: TeamManagerGates; now?: Date; start?: OperationContext["deps"] } = {}): OperationContext {
  const state = readState(FACTORY);
  return {
    projectId: FACTORY,
    runId: "run-test",
    playbook: teamManager(),
    gates: options.gates ?? TEAM_MANAGER_GATES,
    state,
    save: () => writeState(FACTORY, state),
    done: {},
    now: options.now ?? later(3),
    deps: options.start
  };
}

export { PROJECT };
