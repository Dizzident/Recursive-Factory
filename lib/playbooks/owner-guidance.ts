import { listPlaybooks } from "@/lib/mock-db";
import { isOwnerPlaybook } from "@/lib/playbooks/ownership";

/**
 * What every session agent is told about the project's owners: which documents are the source of truth for which area,
 * to read the related ones before changing code, and that changing an owned document needs the owner's approval.
 */
export function buildOwnerGuidance(projectId: string | undefined): string[] {
  if (!projectId) return [];
  const owners = listPlaybooks({ projectIds: [projectId] }).filter((playbook) => isOwnerPlaybook(playbook) && playbook.ownedPaths?.length);
  if (!owners.length) return [];
  const lines = [
    "",
    "## Owner documents",
    "Parts of this project's specification and documentation are owned by owner playbooks. Their documents are in the repository and are the source of truth for their area. Before changing code, read the owner documents that relate to your change and follow them.",
    ...owners.map((owner) => {
      const watched = owner.reviewPaths?.length ? ` Reviews changes to: ${owner.reviewPaths.slice(0, 12).join(", ")}.` : "";
      return `- ${owner.name} owns ${owner.ownedPaths!.join(", ")}.${watched}`;
    }),
    "- Changing an owned document needs that owner's approval: when your work is finished the owner reviews the diff, and it may send the work back with reasons (fix them) or ask a person. Keep changes to owned documents small and say why in the commit message.",
    "- If a design or security rule in an owner document conflicts with your plan, follow the document and say so, instead of working around it."
  ];
  return lines;
}
