"use client";

export default function WorkspaceError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <section className="rounded-xl border border-red-200 bg-red-50 p-6">
      <h1 className="text-xl font-bold text-red-800">Something went wrong</h1>
      <p className="mt-2 text-sm text-red-700">{error.message || "Unexpected error in workspace route."}</p>
      <button onClick={reset} className="mt-4 rounded-md border border-red-300 px-3 py-2 text-sm font-semibold text-red-700">
        Retry
      </button>
    </section>
  );
}
