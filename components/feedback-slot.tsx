import { FeedbackWidget } from "@/components/feedback-widget";
import { getSystemSettings } from "@/lib/mock-db";

/** A completion counts as "just happened" for this long; older ones never prompt. */
export const RECENT_COMPLETION_MS = 10 * 60 * 1000;

export function isRecent(iso: string | undefined, now: number = Date.now()): boolean {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) && now - at <= RECENT_COMPLETION_MS;
}

/** Server wrapper: reads the admin's sampling settings and renders the client widget. */
export function FeedbackSlot(props: {
  subjectType: "session" | "playbook_run" | "investigation" | "plan" | "page";
  subjectId: string;
  pagePath: string;
  promptKey?: string;
}) {
  const settings = getSystemSettings();
  return <FeedbackWidget {...props} sampleRate={settings.feedbackSampleRate} cooldownMinutes={settings.feedbackCooldownMinutes} />;
}
