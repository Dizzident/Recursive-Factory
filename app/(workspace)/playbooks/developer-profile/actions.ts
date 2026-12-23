"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser } from "@/lib/auth";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { parseProfileContent, profileLoosenings, readableContent, refusedLoosenings } from "@/lib/developer-profile";
import type { ProfileFormState } from "@/lib/developer-profile";
import { getLogger } from "@/lib/logging/logger";
import { createAttentionItem, getDeveloperProfile, getProjectById, listPlaybooks, saveDeveloperProfile } from "@/lib/mock-db";
import { canAccessPlaybookProject, canManagePlaybooks } from "@/lib/playbooks/access";
import { oneLine } from "@/lib/playbooks/text";

const logger = getLogger("action.developer-profile");
const PATH = "/playbooks/developer-profile";
const MAX_CONTENT_CHARS = 500_000;

const failed = (messages: string[], tone: "warning" | "danger" = "danger"): ProfileFormState => ({ status: "error", tone, messages });
const STALE = "Nothing was saved: the profile was changed after you opened this page. Copy what you want to keep, reload the page and make your change again.";
const UNREADABLE = "Nothing was saved: the saved profile could not be read. Finished work goes to a person until it is repaired. Tell an administrator.";

function parseJson(text: string): unknown {
  if (text.length > MAX_CONTENT_CHARS) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Without an orchestrator there is no daily digest to list a loosening in, so it goes to the inbox instead. */
function announceWithoutDigest(projectId: string, version: number, loosened: string[]): void {
  if (listPlaybooks({ projectIds: [projectId] }).some((playbook) => playbook.category === "orchestrator" && playbook.enabled)) return;
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `Developer profile loosened (version ${version})`,
    detail: loosened.join(" "),
    recommendation: "Open the developer profile to see the change.",
    link: `${PATH}?projectId=${encodeURIComponent(projectId)}`
  });
}

/** Server actions are public endpoints: who may save, and who may loosen, is decided here. */
export async function saveDeveloperProfileAction(_previous: ProfileFormState, formData: FormData): Promise<ProfileFormState> {
  let state: ProfileFormState = failed(["Nothing was saved. Reload the page and try again."]);
  await runLoggedAction(logger, { route: `${PATH}#save` }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    if (!canManagePlaybooks(actor)) {
      redirect("/dashboard?error=access_denied");
    }
    const projectId = String(formData.get("projectId") || "");
    if (!getProjectById(projectId) || !canAccessPlaybookProject(actor, projectId)) {
      state = failed(["Nothing was saved: you do not have access to that project, or it no longer exists. Ask an administrator."]);
      return;
    }
    setMeta({ projectId });

    const parsed = parseProfileContent(parseJson(String(formData.get("content") || "")));
    if (!parsed.ok) {
      state = failed(parsed.errors);
      return;
    }
    let current;
    try {
      current = getDeveloperProfile(projectId);
    } catch {
      state = failed([UNREADABLE]);
      return;
    }
    const before = current ? readableContent(current) : undefined;
    if (current && !before) {
      state = failed([UNREADABLE]);
      return;
    }
    const expectedVersion = Number(formData.get("baseVersion"));
    if ((current?.version ?? 0) !== expectedVersion) {
      state = failed([STALE], "warning");
      return;
    }
    if (before && JSON.stringify(before) === JSON.stringify(parsed.content)) {
      state = { status: "unchanged" };
      return;
    }
    const loosened = profileLoosenings(before, parsed.content);
    // Names only for the person who is saving; what is stored, logged and listed tells a language by its position.
    const named = profileLoosenings(before, parsed.content, { named: true });
    const refused = refusedLoosenings(actor.role, named);
    if (refused.length) {
      state = failed(["Nothing was saved: only an administrator may loosen the profile. Undo these changes, or ask an administrator to make them.", ...refused]);
      return;
    }
    const saved = saveDeveloperProfile({
      projectId,
      content: parsed.content,
      expectedVersion,
      note: oneLine(String(formData.get("note") || ""), 300),
      author: actor.id,
      loosened
    });
    if (!saved.ok) {
      state = failed([STALE], "warning");
      return;
    }
    const { version } = saved.profile;
    setMeta({ version, loosened: loosened.length });
    if (loosened.length) {
      recordAutopilotEvent({
        projectId,
        ruleId: "developer_profile",
        kind: "recorded",
        actor: actor.id,
        summary: `Loosened the developer profile (version ${version})`,
        outcome: loosened.join(" "),
        refs: { version: String(version) }
      });
      announceWithoutDigest(projectId, version, loosened);
    }
    revalidatePath(PATH);
    state = { status: "saved", version, loosened: named };
  });
  return state;
}
