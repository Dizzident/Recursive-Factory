import { requireSessionUser } from "@/lib/auth";

export default async function InvestigationsPage() {
  await requireSessionUser();

  return (
    <section className="rounded-xl border border-slate-200 bg-panel p-6">
      <h1 className="text-2xl font-bold">Investigation Mode</h1>
      <p className="mt-2 text-sm text-muted">Investigation UI will be implemented in the next task chunk.</p>
    </section>
  );
}
