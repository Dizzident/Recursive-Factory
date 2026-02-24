import Link from "next/link";
import { redirect } from "next/navigation";

import { requireRole } from "@/lib/auth";
import { deactivateUser, getSystemSettings, inviteUser, listUsers, updateSystemSettings, updateUserRole } from "@/lib/mock-db";
import type { UserRole } from "@/lib/types";

function isValidEmail(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

async function inviteUserAction(formData: FormData) {
  "use server";

  const email = String(formData.get("email") || "").trim().toLowerCase();
  const role = String(formData.get("role") || "standard") as UserRole;

  if (!isValidEmail(email)) {
    redirect("/admin?tab=userManagement&modal=inviteUserModal&error=invalid_email");
  }

  inviteUser(email, role);
  redirect("/admin?tab=userManagement&toast=user_invited");
}

async function editUserRoleAction(formData: FormData) {
  "use server";

  const userId = String(formData.get("userId") || "");
  const role = String(formData.get("role") || "") as UserRole;

  if (!userId || !role) {
    redirect("/admin?tab=userManagement&error=invalid_role_update");
  }

  updateUserRole(userId, role);
  redirect("/admin?tab=userManagement&toast=role_updated");
}

async function deactivateUserAction(formData: FormData) {
  "use server";

  const userId = String(formData.get("userId") || "");
  if (!userId) {
    redirect("/admin?tab=userManagement&error=invalid_user");
  }

  deactivateUser(userId);
  redirect("/admin?tab=userManagement&toast=user_deactivated");
}

async function saveSettingsAction(formData: FormData) {
  "use server";

  const defaultAiModel = String(formData.get("defaultAiModel") || "").trim();
  const sourceCodeRoot = String(formData.get("sourceCodeRoot") || "").trim();
  const runtimeDataRoot = String(formData.get("runtimeDataRoot") || "").trim();
  const userHomeRoot = String(formData.get("userHomeRoot") || "").trim();
  const schedulerTimezone = String(formData.get("schedulerTimezone") || "").trim();
  const schedulerEnabled = String(formData.get("schedulerEnabled") || "") === "on";
  const claudeAutoUpdateEnabled = String(formData.get("claudeAutoUpdateEnabled") || "") === "on";
  const githubAppSettings = String(formData.get("githubAppSettings") || "").trim();

  if (!defaultAiModel || !sourceCodeRoot || !runtimeDataRoot || !userHomeRoot || !schedulerTimezone || !githubAppSettings) {
    redirect("/admin?tab=systemSettings&error=invalid_settings");
  }

  updateSystemSettings({
    defaultAiModel,
    storagePath: sourceCodeRoot,
    sourceCodeRoot,
    runtimeDataRoot,
    userHomeRoot,
    schedulerTimezone,
    schedulerEnabled,
    claudeAutoUpdateEnabled,
    githubAppSettings
  });
  redirect("/admin?tab=systemSettings&toast=settings_saved");
}

export default async function AdminPage({
  searchParams
}: {
  searchParams: Promise<{
    tab?: "userManagement" | "systemSettings";
    modal?: "inviteUserModal" | "editUserRoleModal";
    editUserId?: string;
    toast?: string;
    error?: string;
  }>;
}) {
  await requireRole(["admin"]);
  const users = listUsers();
  const settings = getSystemSettings();
  const params = await searchParams;

  const tab = params.tab ?? "userManagement";
  const editingUser = params.editUserId ? users.find((u) => u.id === params.editUserId) : undefined;

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold uppercase tracking-wider">Admin Dashboard</h1>
        <p className="text-muted">Manage users, roles, and global system settings.</p>
      </div>

      {params.toast === "user_invited" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">User Invited</p>
      ) : null}
      {params.toast === "role_updated" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Role Updated</p>
      ) : null}
      {params.toast === "user_deactivated" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">User Deactivated</p>
      ) : null}
      {params.toast === "settings_saved" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Settings Saved</p>
      ) : null}

      {params.error ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Request validation failed. Check inputs and try again.</p>
      ) : null}

      <div className="flex flex-wrap gap-2 border border-accent bg-panel p-2">
        <Link
          href="/admin?tab=userManagement"
          className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${tab === "userManagement" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
        >
          User Management
        </Link>
        <Link
          href="/admin?tab=systemSettings"
          className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${tab === "systemSettings" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
        >
          System Settings
        </Link>
      </div>

      {tab === "userManagement" ? (
        <div className="rf-panel p-6">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-xl font-semibold">Users</h2>
            <Link href="/admin?tab=userManagement&modal=inviteUserModal" className="rf-button-primary">
              Invite User
            </Link>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-accent/30 text-muted">
                  <th className="px-2 py-2 font-medium">Email</th>
                  <th className="px-2 py-2 font-medium">Role</th>
                  <th className="px-2 py-2 font-medium">Status</th>
                  <th className="px-2 py-2 font-medium">Created At</th>
                  <th className="px-2 py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className="border-b border-neutral-900">
                    <td className="px-2 py-3">{user.email}</td>
                    <td className="px-2 py-3">{user.role}</td>
                    <td className="px-2 py-3">{user.active ? "Active" : "Inactive"}</td>
                    <td className="px-2 py-3">{new Date(user.createdAt).toLocaleString()}</td>
                    <td className="px-2 py-3">
                      <div className="flex gap-2">
                        <Link
                          href={`/admin?tab=userManagement&modal=editUserRoleModal&editUserId=${user.id}`}
                          className="border border-accent px-3 py-1.5 text-xs font-semibold uppercase tracking-wider hover:bg-accent hover:text-black"
                        >
                          Edit Role
                        </Link>
                        <form action={deactivateUserAction}>
                          <input type="hidden" name="userId" value={user.id} />
                          <button
                            type="submit"
                            className="border border-danger px-3 py-1.5 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black"
                          >
                            Deactivate
                          </button>
                        </form>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {tab === "systemSettings" ? (
        <div className="rf-panel p-6">
          <h2 className="text-xl font-semibold">System Settings</h2>
          <form action={saveSettingsAction} className="mt-4 space-y-4">
            <label className="block text-xs uppercase tracking-wider text-accent">
              Default AI Model
              <input
                name="defaultAiModel"
                defaultValue={settings.defaultAiModel}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Source Code Root
              <input
                name="sourceCodeRoot"
                defaultValue={settings.sourceCodeRoot}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Runtime Data Root
              <input
                name="runtimeDataRoot"
                defaultValue={settings.runtimeDataRoot}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              User Home Root
              <input
                name="userHomeRoot"
                defaultValue={settings.userHomeRoot}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Scheduler Display Timezone
              <input
                name="schedulerTimezone"
                defaultValue={settings.schedulerTimezone}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="flex items-center gap-3 text-xs uppercase tracking-wider text-accent">
              <input
                name="schedulerEnabled"
                type="checkbox"
                defaultChecked={settings.schedulerEnabled}
              />
              Scheduler Enabled
            </label>
            <label className="flex items-center gap-3 text-xs uppercase tracking-wider text-accent">
              <input
                name="claudeAutoUpdateEnabled"
                type="checkbox"
                defaultChecked={settings.claudeAutoUpdateEnabled}
              />
              Claude Auto Update Enabled
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              GitHub App Settings
              <input
                name="githubAppSettings"
                defaultValue={settings.githubAppSettings}
                className="rf-input mt-2"
                required
              />
            </label>
            <button type="submit" className="rf-button-primary">
              Save Settings
            </button>
          </form>
        </div>
      ) : null}

      {params.modal === "inviteUserModal" ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/80 p-4">
          <div className="rf-panel rf-clip w-full max-w-md p-6">
            <h3 className="text-lg font-semibold">Invite User</h3>
            <form action={inviteUserAction} className="mt-4 space-y-4">
              <label className="block text-xs uppercase tracking-wider text-accent">
                User Email
                <input name="email" type="email" required className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Role Selection
                <select name="role" defaultValue="standard" className="rf-input mt-2">
                  <option value="standard">Standard</option>
                  <option value="power_user">Power User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Link href="/admin?tab=userManagement" className="rf-button-secondary">
                  Cancel
                </Link>
                <button type="submit" className="rf-button-primary">
                  Send Invite
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {params.modal === "editUserRoleModal" && editingUser ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/80 p-4">
          <div className="rf-panel rf-clip w-full max-w-md p-6">
            <h3 className="text-lg font-semibold">Edit User Role</h3>
            <form action={editUserRoleAction} className="mt-4 space-y-4">
              <input type="hidden" name="userId" value={editingUser.id} />
              <label className="block text-xs uppercase tracking-wider text-accent">
                User Email
                <input value={editingUser.email} readOnly className="rf-input mt-2 border-neutral-800 text-muted" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Role Selection
                <select name="role" defaultValue={editingUser.role} className="rf-input mt-2">
                  <option value="standard">Standard</option>
                  <option value="power_user">Power User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Link href="/admin?tab=userManagement" className="rf-button-secondary">
                  Cancel
                </Link>
                <button type="submit" className="rf-button-primary">
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </section>
  );
}
