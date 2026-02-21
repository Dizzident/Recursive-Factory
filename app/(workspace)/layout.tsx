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
    <div className="rf-shell flex min-h-screen flex-col">
      <header className="border-b border-accent bg-black">
        <div className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-4 px-6">
          <div className="flex items-center gap-8">
            <Link href="/dashboard" className="text-lg font-bold tracking-tight text-accent">
              <span className="text-text">&gt;&gt;</span> RECURSIVE_FACTORY
            </Link>
            <MainNav role={user.role} />
          </div>
          <div className="flex items-center gap-4">
            <div className="hidden items-center gap-2 border border-accent bg-panel px-3 py-1 text-[10px] uppercase text-accent sm:flex">
              <span className="h-2 w-2 animate-pulse rounded-full bg-success" />
              <span>System Online</span>
            </div>
            <div className="h-8 w-8 overflow-hidden rounded-full border border-accent bg-panel">
              <img
                src="/screens/images/profile-placeholder.jpg"
                alt="Profile avatar"
                className="h-full w-full object-cover"
              />
            </div>
          </div>
          <form action={signOutAction} className="hidden items-center gap-3 text-xs md:flex">
            <span className="text-muted">{user.email}</span>
            <button type="submit" className="border border-accent px-3 py-1 uppercase tracking-wider hover:bg-accent hover:text-black">
              Sign Out
            </button>
          </form>
        </div>
      </header>

      <main className="mx-auto w-full max-w-7xl flex-1 px-6 py-8">{children}</main>

      <footer className="border-t border-accent bg-panel">
        <div className="mx-auto flex h-8 max-w-7xl items-center justify-between px-4 text-[10px] uppercase tracking-wider">
          <div className="flex items-center text-success">
            <span className="mr-2 h-2 w-2 rounded-full bg-success" />
            FACTORY::ONLINE
          </div>
          <span className="text-muted">LAT: 12ms | MEM: 128MB | V: 2.4.1</span>
        </div>
      </footer>
    </div>
  );
}
