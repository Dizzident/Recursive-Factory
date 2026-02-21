import { requireRole } from "@/lib/auth";

export default async function ImprovementPipelinePage() {
  await requireRole(["power_user", "admin"]);

  return (
    <section className="rounded-xl border border-slate-200 bg-panel p-6">
      <h1 className="text-2xl font-bold">Improvement Pipeline</h1>
      <p className="mt-2 text-sm text-muted">Queue review UI will be implemented in the next task chunk.</p>
    </section>
  );
}
