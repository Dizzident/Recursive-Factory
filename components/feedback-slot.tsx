import { FeedbackWidget } from "@/components/feedback-widget";
import { feedbackCheckinsEnabled } from "@/lib/feedback/checkins";
import { getSystemSettings } from "@/lib/mock-db";

/** A completion counts as "just happened" for this long; older ones never prompt. */
export const RECENT_COMPLETION_MS = 10 * 60 * 1000;

export function isRecent(iso: string | undefined, now: number = Date.now()): boolean {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) && now - at <= RECENT_COMPLETION_MS;
}

/**
 * Server wrapper: reads the admin's sampling settings and renders the client widget. With check-ins off for the project
 * the widget gets no `promptKey`, so the browser does not sample or start its cooldown; "Report a problem" stays.
 */
export function FeedbackSlot({ projectId, promptKey, ...subject }: {
  subjectType: "session" | "playbook_run" | "investigation" | "plan" | "page";
  subjectId: string;
  pagePath: string;
  promptKey?: string;
  projectId?: string;
}) {
  const settings = getSystemSettings();
  return <FeedbackWidget {...subject} promptKey={feedbackCheckinsEnabled(projectId) ? promptKey : undefined} sampleRate={settings.feedbackSampleRate} cooldownMinutes={settings.feedbackCooldownMinutes} />;
}
