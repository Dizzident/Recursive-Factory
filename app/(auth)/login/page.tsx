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
    <main className="min-h-screen bg-[radial-gradient(circle_at_top_right,#d9f99d_0%,#f5f7fb_40%,#f5f7fb_100%)] px-6 py-16">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 rounded-2xl border border-slate-200 bg-panel p-10 shadow-sm">
        <p className="text-sm font-semibold uppercase tracking-wide text-accent">Recursive Factory</p>
        <h1 className="text-4xl font-bold">Autonomous Project Factory</h1>
        <p className="text-muted">
          Authenticate with GitHub to manage projects, run autonomous sessions, and review generated documentation.
        </p>

        {params.error ? (
          <p className="rounded-md border border-danger/20 bg-danger/10 px-3 py-2 text-sm text-danger">
            Enter a valid email to continue.
          </p>
        ) : null}

        <form action={loginAction} className="space-y-4">
          <label className="block text-sm font-medium">
            GitHub Email
            <input
              name="email"
              type="email"
              required
              placeholder="you@company.com"
              className="mt-1 w-full rounded-md border border-slate-300 bg-white px-3 py-2"
            />
          </label>
          <button
            type="submit"
            className="w-full rounded-md bg-accent px-4 py-2 font-semibold text-white hover:opacity-90"
          >
            Login with GitHub
          </button>
        </form>

        <div className="text-sm text-muted">
          <p className="mb-2 font-medium">Demo accounts:</p>
          <ul className="space-y-1">
            {demoAccounts.map((email) => (
              <li key={email}>{email}</li>
            ))}
          </ul>
        </div>
      </div>
    </main>
  );
}
