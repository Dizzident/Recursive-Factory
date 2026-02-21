import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

import { MainNav } from "@/components/main-nav";
import { requireSessionUser, signOut } from "@/lib/auth";

async function signOutAction() {
  "use server";

  await signOut();
  redirect("/login");
}

export default async function AppLayout({ children }: { children: ReactNode }) {
  const user = await requireSessionUser();

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-panel">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4 px-6 py-4">
          <div className="flex items-center gap-8">
            <Link href="/dashboard" className="text-lg font-bold text-text">
              Recursive Factory
            </Link>
            <MainNav role={user.role} />
          </div>
          <form action={signOutAction} className="flex items-center gap-3 text-sm">
            <span className="text-muted">{user.email}</span>
            <button type="submit" className="rounded-md border border-slate-300 px-3 py-1.5 hover:bg-slate-50">
              Sign Out
            </button>
          </form>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl px-6 py-8">{children}</main>

      <footer className="mt-10 border-t border-slate-200 bg-panel">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4 text-sm text-muted">
          <span>© 2026 Recursive Factory</span>
          <span className="font-medium text-accent">Factory Operational</span>
        </div>
      </footer>
    </div>
  );
}
