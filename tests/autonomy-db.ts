export {
  getSessionById,
  listAttentionItems,
  listAutopilotAudit,
  getImprovementTask,
  listSessionsForProject
} from "@/lib/mock-db";
import { recordAgentTurn } from "@/lib/mock-db";

export function noteAgentWorkingFor(sessionId: string) {
  recordAgentTurn(sessionId, { state: "working" });
}
