"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import { createTokenAnimator } from "@/lib/workflows/view/controller";
import type { PlacedToken } from "@/lib/workflows/view/controller";
import { countsByStep, layoutGraph, replayRun, tokensForRuns } from "@/lib/workflows/view/model";
import type { RunView } from "@/lib/workflows/view/model";
import type { WorkflowSnapshot } from "@/lib/workflows/view/snapshot";
import type { StepDefinition, ThreadMessage } from "@/lib/workflows/types";
import { WorkflowGraph } from "./workflow-graph";

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Animated tokens of one graph; no timers survive unmounting and nothing moves while the tab is hidden. */
function AnimatedGraph({ name, steps, runs, projectId, showCounts }: { name: string; steps: StepDefinition[]; runs: RunView[]; projectId: string; showCounts?: boolean }) {
  const [tokens, setTokens] = useState<PlacedToken[]>(() => tokensForRuns(runs).map((token) => ({ ...token, at: token.stepId })));
  const [still, setStill] = useState(false);
  const animator = useRef<ReturnType<typeof createTokenAnimator>>(undefined);
  const shape = useMemo(() => JSON.stringify(steps.map((step) => [step.id, step.needs])), [steps]);

  useEffect(() => {
    setStill(prefersReducedMotion());
    const instance = createTokenAnimator({ graph: layoutGraph(steps), onFrame: setTokens, reducedMotion: prefersReducedMotion, hidden: () => document.hidden });
    const onVisibility = () => {
      if (document.hidden) instance.pause();
    };
    document.addEventListener("visibilitychange", onVisibility);
    animator.current = instance;
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      instance.dispose();
    };
    // The graph only changes when the workflow's shape does.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shape]);

  useEffect(() => {
    animator.current?.update(tokensForRuns(runs));
  }, [runs, shape]);

  return <WorkflowGraph name={name} steps={steps} tokens={tokens} counts={showCounts ? countsByStep(steps, runs) : undefined} projectId={projectId} still={still} />;
}

/** All workflows of a project at once, following the server's change stream. */
export function LiveWorkflows({ projectId, initial, onlyActive = false, query = "" }: { projectId: string; initial: WorkflowSnapshot; onlyActive?: boolean; query?: string }) {
  const [snapshot, setSnapshot] = useState(initial);

  useEffect(() => {
    const source = new EventSource(`/api/projects/${encodeURIComponent(projectId)}/workflows/stream${query ? `?${query}` : ""}`);
    source.onmessage = (event) => setSnapshot(JSON.parse(event.data as string) as WorkflowSnapshot);
    return () => source.close();
  }, [projectId, query]);

  useEffect(() => setSnapshot(initial), [initial]);

  const shown = snapshot.workflows.filter((workflow) => !onlyActive || tokensForRuns(workflow.runs).length);
  if (!shown.length) return <p className="text-sm text-muted">No workflow is running.</p>;
  return (
    <div className="space-y-5">
      {shown.map((workflow) => (
        <div key={workflow.templateKey}>
          <h3 className="mb-1 text-xs uppercase tracking-wider text-accent">{workflow.name}</h3>
          <AnimatedGraph name={workflow.name} steps={workflow.steps} runs={workflow.runs} projectId={projectId} showCounts />
        </div>
      ))}
    </div>
  );
}

/** A run's graph: live while it runs, and steppable through its thread once it has finished. */
export function RunGraph({ projectId, name, run, thread, cut = false }: { projectId: string; name: string; run: RunView; thread: ThreadMessage[]; cut?: boolean }) {
  const finished = run.status !== "running" && run.status !== "waiting";
  const [position, setPosition] = useState<number | undefined>(undefined);
  const runs = useMemo(() => [position === undefined ? run : replayRun(run, thread, position)], [run, thread, position]);
  const message = position ? thread[position - 1] : undefined;
  return (
    <div className="space-y-3">
      <AnimatedGraph name={name} steps={run.steps} runs={runs} projectId={projectId} />
      {finished && cut ? <p className="text-xs text-warning">Replay covers the first {thread.length} thread messages only; the run has more.</p> : null}
      {finished && thread.length ? (
        <label className="block text-xs uppercase tracking-wider text-accent">
          Replay
          <input type="range" min={0} max={thread.length} value={position ?? thread.length} onChange={(event) => setPosition(Number(event.target.value))} className="mt-1 block w-full max-w-md" aria-valuetext={message?.summary ?? "end of the run"} />
          {message ? (
            <span className="block normal-case text-muted">
              {message.seq}. {message.role}: {message.summary.slice(0, 160)}
            </span>
          ) : null}
        </label>
      ) : null}
    </div>
  );
}
