import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";

import { LiveRefresh } from "@/components/live-refresh";
import { MainNav } from "@/components/main-nav";
import { MobileMenu } from "@/components/mobile-menu";
import { requireSessionUser, signOut } from "@/lib/auth";
import { getFrameStatus, type FrameStatus } from "@/lib/frame-status";
import { countOpenAttentionForUser, listActiveUsersWithDefaultPasswords, readChangeVersion } from "@/lib/mock-db";
import { ensureApplicationRuntimeStarted } from "@/lib/startup";
import packageJson from "@/package.json";

// "Online" says that the agent host answers, not that everything is healthy.
const FRAME_STATUS: Record<FrameStatus, { chip: string; footer: string; dot: string; text: string }> = {
  online: { chip: "System Online", footer: "FACTORY::ONLINE", dot: "animate-pulse bg-success", text: "text-success" },
  degraded: { chip: "System Degraded", footer: "FACTORY::DEGRADED", dot: "bg-warning", text: "text-warning" },
  unknown: { chip: "System Status Unknown", footer: "FACTORY::UNKNOWN", dot: "bg-muted", text: "text-muted" }
};

async function signOutAction() {
  "use server";

  await signOut();
  redirect("/login");
}

export default async function AppLayout({ children }: { children: ReactNode }) {
  ensureApplicationRuntimeStarted();
  const user = await requireSessionUser();
  // Admins see which active accounts still use a published default password.
  const defaultPasswordUsers = user.role === "admin" ? listActiveUsersWithDefaultPasswords() : [];
  const attentionCount = countOpenAttentionForUser(user.id);
  const status = FRAME_STATUS[await getFrameStatus()];

  return (
    <div className="rf-shell flex min-h-screen flex-col">
      <LiveRefresh version={readChangeVersion(user.id)} />
      <header className="relative border-b border-accent bg-black">
        <div className="mx-auto flex h-16 w-full max-w-384 items-center justify-between gap-4 px-6">
          <div className="flex min-w-0 items-center gap-8 sm:min-w-auto">
            <Link href="/dashboard" className="whitespace-nowrap text-sm font-bold tracking-tight text-accent max-sm:min-w-0 max-sm:truncate sm:text-lg">
              RECURSIVE_FACTORY
            </Link>
            <MainNav role={user.role} attentionCount={attentionCount} />
          </div>
          <div className="flex items-center gap-4">
            <div className="hidden items-center gap-2 border border-accent bg-panel px-3 py-1 text-[10px] uppercase text-accent sm:flex">
              <span className={`h-2 w-2 rounded-full ${status.dot}`} />
              <span>{status.chip}</span>
            </div>
            <div className="hidden h-8 w-8 overflow-hidden rounded-full sm:block border border-accent bg-panel">
              <img
                src="/images/profile-placeholder.jpg"
                alt="Profile avatar"
                className="h-full w-full object-cover"
              />
            </div>
            <MobileMenu role={user.role} attentionCount={attentionCount} email={user.email} signOutAction={signOutAction} />
          </div>
          <form action={signOutAction} className="hidden items-center gap-3 text-xs md:flex">
            <Link href="/account" className="text-muted hover:text-accent" title="Account settings">
              {user.email}
            </Link>
            <button type="submit" className="border border-accent px-3 py-1 uppercase tracking-wider hover:bg-accent hover:text-black">
              Sign Out
            </button>
          </form>
        </div>
      </header>

      {defaultPasswordUsers.length ? (
        <div className="border-b border-warning bg-warning/10">
          <p className="mx-auto max-w-384 px-6 py-2 text-xs text-warning">
            Security: {defaultPasswordUsers.map((account) => account.username).join(", ")}{" "}
            {defaultPasswordUsers.length === 1 ? "still uses a" : "still use"} default password
            {defaultPasswordUsers.length === 1 ? "" : "s"}. Anyone who can reach this server can sign in as{" "}
            {defaultPasswordUsers.length === 1 ? "that account" : "those accounts"}.{" "}
            <Link href="/account" className="underline">
              Change your password
            </Link>{" "}
            and deactivate unused accounts in Admin.
          </p>
        </div>
      ) : null}

      <main className="mx-auto w-full max-w-384 flex-1 px-6 py-8">{children}</main>

      <footer className="border-t border-accent bg-panel">
        <div className="mx-auto flex h-8 max-w-384 items-center justify-between px-4 text-[10px] uppercase tracking-wider">
          <div className={`flex items-center ${status.text}`}>
            <span className={`mr-2 h-2 w-2 rounded-full ${status.dot.replace("animate-pulse ", "")}`} />
            {status.footer}
          </div>
          <span className="text-muted">V: {packageJson.version}</span>
        </div>
      </footer>
    </div>
  );
}
