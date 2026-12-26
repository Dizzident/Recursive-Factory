/**
 * Raises the owner's question about a deploy that scripts/exposure-guard.mjs refused on the server. The file comes through
 * a folder that is mounted read-only into the app; it is treated as untrusted text, and it can only add a question.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

import { requestDecision } from "@/lib/autonomy/decisions";
import { updaterStatusDir } from "@/lib/host-updater/status";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getProjectById } from "@/lib/mock-db";
import { oneLine, redactText } from "@/lib/playbooks/text";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

const logger = getLogger("must-ask.deploy");
const MAX_BYTES = 8 * 1024;

function readRequest(): { id: string; changes: string[]; at: number } | undefined {
  let fd: number;
  try {
    fd = openSync(join(updaterStatusDir(), "exposure-request.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error("not a small regular file");
    const buffer = Buffer.alloc(MAX_BYTES);
    const value = JSON.parse(buffer.toString("utf8", 0, readSync(fd, buffer, 0, MAX_BYTES, 0))) as { id?: unknown; changes?: unknown } | null;
    if (typeof value?.id !== "string" || !/^[0-9a-f]{32}$/.test(value.id) || !Array.isArray(value.changes) || !value.changes.length || !value.changes.every((change) => typeof change === "string")) throw new Error("unexpected content");
    return { id: value.id, at: stat.mtimeMs, changes: (value.changes as string[]).slice(0, 20).map((change) => oneLine(redactText(change), 200)) };
  } finally {
    closeSync(fd);
  }
}

/** The question's key; another one when the owner said no and somebody started the same deploy again after that. */
function keyFor({ id, at }: { id: string; at: number }): string {
  const first = `must-ask:deploy:${id}`;
  let key = first;
  for (let asked = findDecisionByKey(TEMPLATE_PROJECT_ID, key); asked?.decision?.answer?.optionId === "refuse" && Date.parse(asked.decision.answer.answeredAt) < at; asked = findDecisionByKey(TEMPLATE_PROJECT_ID, key)) key = `${first}:${asked.id}`;
  return key;
}

/** One question per refused change; asking again for the same one finds the first. */
export function raiseDeployQuestion(): void {
  try {
    const request = readRequest();
    if (!request || !getProjectById(TEMPLATE_PROJECT_ID)) return;
    const what = `After the next update the app would be open to more than now: ${request.changes.join("; ")}.`;
    requestDecision({
      projectId: TEMPLATE_PROJECT_ID,
      dedupeKey: keyFor(request),
      title: "Needs your yes: who can reach the app",
      question: "An update was stopped because it would change who can reach the app. Should this change go ahead?",
      context: `${what}\n\nThe app keeps running as it is until you decide. Updates wait for your answer.`,
      options: [
        { id: "allow", label: "Allow it", description: "The next update may open this." },
        { id: "refuse", label: "Do not allow it", description: "Updates stay stopped until the setting is taken back." }
      ],
      ruleId: "must_ask:access",
      action: { type: "record_only", topic: "deploy" },
      mustAsk: [{ item: "access", key: "exposure:deploy", what, fingerprint: request.id }]
    });
  } catch (error) {
    logger.error("could not read the refused deploy", { error: serializeError(error) });
  }
}
