import { requireRole } from "@/lib/auth";

export default async function AgentsPage() {
  await requireRole(["power_user", "admin"]);

  return (
    <section className="rounded-xl border border-slate-200 bg-panel p-6">
      <h1 className="text-2xl font-bold">Agent Management</h1>
      <p className="mt-2 text-sm text-muted">Agent editor and test suite flows will be implemented in the next task chunk.</p>
    </section>
  );
}
