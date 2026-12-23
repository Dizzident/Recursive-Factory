import Link from "next/link";

import { postOwnersChatAction } from "@/app/(workspace)/projects/[projectId]/actions";
import type { RawParams } from "@/components/list-filters";
import { ListPager } from "@/components/list-pager";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import type { Page } from "@/lib/list-query";
import type { OwnersChatMessage } from "@/lib/types";

function runHref(projectId: string, message: OwnersChatMessage): string | undefined {
  if (!message.runId) return undefined;
  if (message.runKind === "workflow") return `/projects/${projectId}/workflows/${message.runId}`;
  return message.playbookId ? `/playbooks/${message.playbookId}?run=${message.runId}` : undefined;
}

/** The project's owners' chat, newest first. The page gives it only to project members. */
export function OwnersChatPanel({ projectId, page, params }: { projectId: string; page: Page<OwnersChatMessage>; params: RawParams }) {
  return (
    <article id="owners-chat" className="rf-panel p-5" data-testid="owners-chat">
      <h2 className="text-lg uppercase tracking-wider text-accent">Owners&apos; chat</h2>
      <p className="mt-1 text-sm text-muted">
        What the owners found, discussed and ranked. Only project members see it. The next owners&apos; review reads your message as a person&apos;s input; it is not an approval.
      </p>
      <form action={postOwnersChatAction} className="mt-3 space-y-2">
        <input type="hidden" name="projectId" value={projectId} />
        <label className="block text-xs uppercase tracking-wider text-accent">
          Message to the owners
          <textarea name="message" required maxLength={3000} rows={2} className="rf-input mt-2" />
        </label>
        <PendingSubmitButton pendingLabel="Posting..." className="rf-button-secondary">
          Post
        </PendingSubmitButton>
      </form>
      {page.items.length ? (
        <ul className="mt-4 space-y-2 text-sm">
          {page.items.map((message) => {
            const href = runHref(projectId, message);
            return (
              <li key={message.id} className="border border-neutral-900 bg-black px-3 py-2">
                <p className="text-xs text-muted">
                  {message.authorName}
                  {message.authorType === "person" ? <span className="text-warning"> (person)</span> : null} • {message.createdAt.slice(0, 16).replace("T", " ")} UTC
                  {message.authorType !== "person" && message.personInfluenced ? <span className="text-warning"> • after a person&apos;s message</span> : null}
                  {href ? (
                    <>
                      {" "}
                      • <Link href={href}>run</Link>
                    </>
                  ) : null}
                </p>
                <p className="whitespace-pre-wrap break-words">{message.text}</p>
                {message.taskIds?.length ? <p className="text-xs text-muted">Tasks: {message.taskIds.join(", ")}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-4 text-sm text-muted">No messages yet.</p>
      )}
      <ListPager path={`/projects/${projectId}`} params={params} page={page} prefix="chat_" hash="#owners-chat" />
    </article>
  );
}
