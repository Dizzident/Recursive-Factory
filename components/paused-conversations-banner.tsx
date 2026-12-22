import Link from "next/link";

import { AutoRefresh } from "@/components/auto-refresh";
import type { PausedConversation } from "@/lib/agent-host/paused";

/** Paused or resuming conversations of a project or session. `refresh` keeps the page current while that can change. */
export function PausedConversationsBanner({ projectId, conversations, refresh }: { projectId: string; conversations: PausedConversation[]; refresh: boolean }) {
  return (
    <>
      {refresh ? <AutoRefresh /> : null}
      {conversations.length ? (
        <div className="border-l-4 border-warning bg-panel p-4 text-sm" role="status">
          <ul className="space-y-1">
            {conversations.map((conversation) => (
              <li key={conversation.runtimeSessionId}>
                <span className="font-semibold uppercase tracking-wider text-warning">{conversation.state === "resuming" ? "Resuming" : "Paused"}</span>{" "}
                <Link href={`/projects/${projectId}/sessions/${conversation.appSessionId}`} className="text-accent">
                  Session {conversation.appSessionId}
                </Link>
                <span className="text-muted">
                  {conversation.state === "resuming"
                    ? " • the conversation continues shortly."
                    : ` • the conversation is paused${conversation.pausedAt ? ` since ${conversation.pausedAt.slice(0, 16).replace("T", " ")} UTC` : ""}.`}
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  );
}
