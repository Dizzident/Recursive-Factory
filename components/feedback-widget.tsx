"use client";

import { useEffect, useId, useState, useTransition, type KeyboardEvent } from "react";

import { claimFeedbackPromptAction, submitFeedbackAction } from "@/app/(workspace)/feedback/actions";
import { decideAndRemember } from "@/lib/feedback/client-state";
import { createClientLogger } from "@/lib/logging/client-logger";

const logger = createClientLogger("feedback");

type Subject = { subjectType: "session" | "playbook_run" | "investigation" | "plan" | "page"; subjectId: string };

/**
 * The feedback check-in: a "Report a problem" link that is always there, and a small non-blocking "How is this
 * going?" prompt that appears for about one in four completions (rate and cooldown are admin settings).
 * `promptKey` identifies the completion (e.g. "completed"); pass undefined while nothing has just finished.
 */
export function FeedbackWidget({
  subjectType,
  subjectId,
  pagePath,
  promptKey,
  sampleRate,
  cooldownMinutes
}: Subject & { pagePath: string; promptKey?: string; sampleRate: number; cooldownMinutes: number }) {
  const [mode, setMode] = useState<"closed" | "prompt" | "form">("closed");
  const [rating, setRating] = useState<"good" | "bad">("bad");
  const [comment, setComment] = useState("");
  const [status, setStatus] = useState<"idle" | "sent" | "error">("idle");
  const [pending, startTransition] = useTransition();
  const titleId = useId();

  // The box does not block the page, so only an Escape pressed inside it closes it. An unsent comment stays, as on Cancel.
  function closeOnEscape(event: KeyboardEvent) {
    const { repeat, isComposing, keyCode } = event.nativeEvent;
    if (event.key !== "Escape" || event.defaultPrevented || repeat || isComposing || keyCode === 229) return;
    event.preventDefault();
    setMode("closed");
  }

  useEffect(() => {
    if (!promptKey) {
      return;
    }
    const itemKey = `${subjectType}:${subjectId}:${promptKey}`;
    const decision = decideAndRemember(window.localStorage, { sampleRate, cooldownMinutes }, itemKey, new Date(), Math.random());
    if (!decision.show) {
      logger.debug("feedback prompt skipped", { subjectType, reason: decision.reason });
      return;
    }
    // The server enforces cooldown and never-twice again, so a second device or a cleared storage cannot nag.
    claimFeedbackPromptAction(subjectType, subjectId, itemKey)
      .then((claim) => {
        if (claim.show) {
          logger.info("feedback prompt shown", { subjectType });
          setMode("prompt");
        }
      })
      .catch((error: unknown) => logger.warn("feedback prompt claim failed", { subjectType, error: error instanceof Error ? error.message : String(error) }));
  }, [subjectType, subjectId, promptKey, sampleRate, cooldownMinutes]);

  function send(nextRating: "good" | "bad", text: string) {
    startTransition(async () => {
      try {
        const result = await submitFeedbackAction({ subjectType, subjectId, rating: nextRating, comment: text, pagePath });
        setStatus(result.ok ? "sent" : "error");
        logger.info("feedback submitted", { subjectType, rating: nextRating, ok: result.ok });
        if (result.ok) {
          // The one-click "Good" sends no text, so it must leave an unsent draft alone.
          if (text) {
            setComment("");
          }
          setMode("closed");
        }
      } catch (error) {
        setStatus("error");
        logger.error("feedback submit failed", { subjectType, error: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  return (
    <>
      <div className="flex items-center gap-3 text-xs text-muted">
        <button type="button" className="uppercase tracking-wider underline hover:text-accent" onClick={() => { setRating("bad"); setMode("form"); }}>
          Report a problem
        </button>
        {status === "sent" ? <span className="text-success">Thanks for the feedback.</span> : null}
      </div>

      {mode !== "closed" ? (
        <div role="dialog" aria-labelledby={titleId} onKeyDown={closeOnEscape} className="rf-panel fixed bottom-4 right-4 z-30 w-80 border border-accent p-4 text-sm shadow-lg">
          {mode === "prompt" ? (
            <>
              <p id={titleId} className="font-semibold">How is this going?</p>
              <div className="mt-3 flex items-center gap-2">
                <button type="button" disabled={pending} className="rf-button-secondary" onClick={() => send("good", "")}>
                  Good
                </button>
                <button type="button" disabled={pending} className="rf-button-secondary" onClick={() => { setRating("bad"); setMode("form"); }}>
                  Bad
                </button>
                <button type="button" className="ml-auto text-xs text-muted underline" onClick={() => setMode("form")}>
                  Tell us more
                </button>
                <button type="button" aria-label="Dismiss" className="text-muted hover:text-accent" onClick={() => setMode("closed")}>
                  ✕
                </button>
              </div>
            </>
          ) : (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                send(rating, comment);
              }}
              className="space-y-3"
            >
              <label className="block text-xs uppercase tracking-wider text-accent">
                <span id={titleId}>What went wrong?</span>
                <textarea value={comment} onChange={(event) => setComment(event.target.value)} rows={4} maxLength={2000} className="rf-input mt-2" placeholder="Describe what happened. Please leave out passwords and keys." />
              </label>
              {status === "error" ? <p className="text-xs text-danger">Could not send the feedback. Try again.</p> : null}
              <div className="flex items-center gap-2">
                <button type="submit" disabled={pending} className="rf-button-primary">
                  Send
                </button>
                <button type="button" className="text-xs text-muted underline" onClick={() => setMode("closed")}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      ) : null}
    </>
  );
}
