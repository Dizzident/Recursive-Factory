"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

/**
 * Re-renders the current server page every `intervalMs` while mounted (for background job progress). With
 * `onlyWhenVisible`, it skips the refresh while the tab is hidden and refreshes once when the tab is shown again.
 */
export function AutoRefresh({ intervalMs = 4000, onlyWhenVisible = false }: { intervalMs?: number; onlyWhenVisible?: boolean }) {
  const router = useRouter();

  useEffect(() => {
    const timer = setInterval(() => {
      if (!onlyWhenVisible || document.visibilityState === "visible") router.refresh();
    }, intervalMs);
    const onVisible = () => {
      if (document.visibilityState === "visible") router.refresh();
    };
    if (onlyWhenVisible) document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      if (onlyWhenVisible) document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, intervalMs, onlyWhenVisible]);

  return null;
}
