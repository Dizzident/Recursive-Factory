import { requireSessionUser } from "@/lib/auth";
import { MIN_PASSWORD_LENGTH, userHasDefaultPassword } from "@/lib/mock-db";

import { PendingSubmitButton } from "@/components/pending-submit-button";

import { changePasswordAction } from "./actions";

const ERRORS: Record<string, string> = {
  password_mismatch: "The new passwords do not match.",
  invalid_current_password: "The current password is incorrect.",
  password_too_short: `Use at least ${MIN_PASSWORD_LENGTH} characters.`,
  password_unchanged: "Choose a password different from the current one.",
  password_is_default: "That password is a published default. Choose another.",
  user_not_found: "Your account could not be found."
};

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ error?: string; changed?: string }> }) {
  const user = await requireSessionUser();
  const params = await searchParams;
  const usesDefaultPassword = userHasDefaultPassword(user);

  return (
    <section className="mx-auto max-w-xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold uppercase tracking-wider">Account</h1>
        <p className="text-sm text-muted">
          {user.username} · {user.email} · {user.role.replace("_", " ")}
        </p>
      </div>

      {usesDefaultPassword ? (
        <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          This account still uses a default password that is published in the documentation. Change it now.
        </p>
      ) : null}
      {params.changed === "1" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Password changed.</p>
      ) : null}
      {params.error && ERRORS[params.error] ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">{ERRORS[params.error]}</p>
      ) : null}

      <form action={changePasswordAction} className="rf-panel rf-clip space-y-4 p-6">
        <h2 className="text-lg uppercase tracking-wider text-accent">Change Password</h2>
        <label className="block text-xs uppercase tracking-wider text-accent">
          Current Password
          <input name="currentPassword" type="password" required autoComplete="current-password" className="rf-input mt-2" />
        </label>
        <label className="block text-xs uppercase tracking-wider text-accent">
          New Password
          <input
            name="newPassword"
            type="password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            autoComplete="new-password"
            className="rf-input mt-2"
          />
        </label>
        <label className="block text-xs uppercase tracking-wider text-accent">
          Confirm New Password
          <input
            name="confirmPassword"
            type="password"
            required
            minLength={MIN_PASSWORD_LENGTH}
            autoComplete="new-password"
            className="rf-input mt-2"
          />
        </label>
        <PendingSubmitButton pendingLabel="Saving…" className="rf-button-primary">
          Change Password
        </PendingSubmitButton>
      </form>
    </section>
  );
}
