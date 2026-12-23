"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef } from "react";

import { createClientLogger } from "@/lib/logging/client-logger";
import type { ChangeVersion } from "@/lib/types";

const logger = createClientLogger("live-refresh");

/**
 * Re-renders the current server page when watched data changed. `version` is what the server rendered the layout with; a
 * refresh renders the layout again, so it catches up, and a refresh that failed is tried again at the next poll. Client
 * state, typed text included, survives a refresh. Polls only while the tab is visible and never twice at once.
 */
export function LiveRefresh({ version, intervalMs = 10_000 }: { version: ChangeVersion; intervalMs?: number }) {
  const router = useRouter();
  const shown = useRef(version);
  shown.current = version;

  useEffect(() => {
    let busy = false;
    let stopped = false;
    const check = async () => {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      try {
        const response = await fetch("/api/changes", { cache: "no-store", signal: AbortSignal.timeout(intervalMs) });
        if (!response.ok) return;
        const next = (await response.json()) as ChangeVersion;
        if (!stopped && (next.changes !== shown.current.changes || next.projects !== shown.current.projects)) router.refresh();
      } catch (error) {
        logger.debug("change check failed", { error: String(error) });
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void check(), intervalMs);
    const onVisible = () => void check();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, intervalMs]);

  return null;
}
