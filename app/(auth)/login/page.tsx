import { redirect } from "next/navigation";

import { getDemoAccounts, getSessionUser, loginWithGithubDemo } from "@/lib/auth";

async function loginAction(formData: FormData) {
  "use server";

  const email = String(formData.get("email") || "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    redirect("/login?error=invalid_email");
  }

  await loginWithGithubDemo(email);
  redirect("/dashboard");
}

export default async function LoginPage({
  searchParams
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const user = await getSessionUser();
  if (user) {
    redirect("/dashboard");
  }

  const params = await searchParams;
  const demoAccounts = getDemoAccounts();

  return (
    <main className="rf-shell relative flex min-h-screen items-center justify-center overflow-hidden px-6 py-16">
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute left-0 top-0 h-16 w-16 border-l-2 border-t-2 border-accent" />
        <div className="absolute right-0 top-0 h-16 w-16 border-r-2 border-t-2 border-accent" />
        <div className="absolute bottom-0 left-0 h-16 w-16 border-b-2 border-l-2 border-accent" />
        <div className="absolute bottom-0 right-0 h-16 w-16 border-b-2 border-r-2 border-accent" />
      </div>

      <div className="rf-panel relative z-10 w-full max-w-xl p-8 shadow-[0_0_30px_rgba(236,72,153,0.12)]">
        <p className="border-t-2 border-accent pt-4 text-center text-xl font-bold tracking-[0.22em] text-accent">
          RECURSIVE_FACTORY
        </p>
        <h1 className="mt-6 text-center text-3xl font-bold text-text">AUTONOMOUS DEV TERMINAL</h1>
        <p className="mt-3 text-center text-sm text-muted">
          Authenticate with GitHub to access projects, sessions, and investigations.
        </p>

        {params.error ? (
          <p className="mt-5 border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
            Enter a valid email to continue.
          </p>
        ) : null}

        <form action={loginAction} className="mt-6 space-y-4">
          <label className="block text-xs uppercase tracking-wider text-accent">
            GitHub Email
            <input
              name="email"
              type="email"
              required
              placeholder="you@company.com"
              className="rf-input mt-2"
            />
          </label>
          <button type="submit" className="rf-button-primary w-full py-3">
            Initialize Session via GitHub
          </button>
        </form>

        <div className="mt-8 border-t border-neutral-900 pt-5 text-xs text-muted">
          <p className="mb-2 uppercase tracking-wider">Demo accounts</p>
          <ul className="space-y-1 font-semibold text-text">
            {demoAccounts.map((email) => (
              <li key={email}>{email}</li>
            ))}
          </ul>
        </div>
      </div>
    </main>
  );
}
