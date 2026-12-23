"use client";

export default function WorkspaceError({ reset }: { error: Error; reset: () => void }) {
  return (
    <section role="alert" className="border border-danger bg-danger/10 p-6">
      <h1 className="text-xl font-bold uppercase tracking-wider text-danger">Something went wrong</h1>
      <p className="mt-2 text-sm">This page could not be loaded. Retry, and if it keeps failing tell an administrator.</p>
      <button type="button" onClick={reset} className="rf-button-secondary mt-4">
        Retry
      </button>
    </section>
  );
}
