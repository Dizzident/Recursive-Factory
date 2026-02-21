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
  const storagePath = String(formData.get("storagePath") || "").trim();
  const githubAppSettings = String(formData.get("githubAppSettings") || "").trim();

  if (!defaultAiModel || !storagePath || !githubAppSettings) {
    redirect("/admin?tab=systemSettings&error=invalid_settings");
  }

  updateSystemSettings({ defaultAiModel, storagePath, githubAppSettings });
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
        <h1 className="text-3xl font-bold">Admin Dashboard</h1>
        <p className="text-muted">Manage users, roles, and global system settings.</p>
      </div>

      {params.toast === "user_invited" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">User Invited</p>
      ) : null}
      {params.toast === "role_updated" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">Role Updated</p>
      ) : null}
      {params.toast === "user_deactivated" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">User Deactivated</p>
      ) : null}
      {params.toast === "settings_saved" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">Settings Saved</p>
      ) : null}

      {params.error ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Request validation failed. Check inputs and try again.</p>
      ) : null}

      <div className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-panel p-2">
        <Link
          href="/admin?tab=userManagement"
          className={`rounded-md px-3 py-1.5 text-sm font-medium ${tab === "userManagement" ? "bg-accent text-white" : "hover:bg-slate-100"}`}
        >
          User Management
        </Link>
        <Link
          href="/admin?tab=systemSettings"
          className={`rounded-md px-3 py-1.5 text-sm font-medium ${tab === "systemSettings" ? "bg-accent text-white" : "hover:bg-slate-100"}`}
        >
          System Settings
        </Link>
      </div>

      {tab === "userManagement" ? (
        <div className="rounded-xl border border-slate-200 bg-panel p-6">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-xl font-semibold">Users</h2>
            <Link href="/admin?tab=userManagement&modal=inviteUserModal" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
              Invite User
            </Link>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-slate-200 text-muted">
                  <th className="px-2 py-2 font-medium">Email</th>
                  <th className="px-2 py-2 font-medium">Role</th>
                  <th className="px-2 py-2 font-medium">Status</th>
                  <th className="px-2 py-2 font-medium">Created At</th>
                  <th className="px-2 py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className="border-b border-slate-100">
                    <td className="px-2 py-3">{user.email}</td>
                    <td className="px-2 py-3">{user.role}</td>
                    <td className="px-2 py-3">{user.active ? "Active" : "Inactive"}</td>
                    <td className="px-2 py-3">{new Date(user.createdAt).toLocaleString()}</td>
                    <td className="px-2 py-3">
                      <div className="flex gap-2">
                        <Link
                          href={`/admin?tab=userManagement&modal=editUserRoleModal&editUserId=${user.id}`}
                          className="rounded-md border border-slate-300 px-3 py-1.5 text-xs font-medium hover:bg-slate-50"
                        >
                          Edit Role
                        </Link>
                        <form action={deactivateUserAction}>
                          <input type="hidden" name="userId" value={user.id} />
                          <button
                            type="submit"
                            className="rounded-md border border-red-300 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50"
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
        <div className="rounded-xl border border-slate-200 bg-panel p-6">
          <h2 className="text-xl font-semibold">System Settings</h2>
          <form action={saveSettingsAction} className="mt-4 space-y-4">
            <label className="block text-sm font-medium">
              Default AI Model
              <input
                name="defaultAiModel"
                defaultValue={settings.defaultAiModel}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                required
              />
            </label>
            <label className="block text-sm font-medium">
              Storage Path Configuration
              <input
                name="storagePath"
                defaultValue={settings.storagePath}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                required
              />
            </label>
            <label className="block text-sm font-medium">
              GitHub App Settings
              <input
                name="githubAppSettings"
                defaultValue={settings.githubAppSettings}
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                required
              />
            </label>
            <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:opacity-90">
              Save Settings
            </button>
          </form>
        </div>
      ) : null}

      {params.modal === "inviteUserModal" ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl bg-panel p-6 shadow-lg">
            <h3 className="text-lg font-semibold">Invite User</h3>
            <form action={inviteUserAction} className="mt-4 space-y-4">
              <label className="block text-sm font-medium">
                User Email
                <input name="email" type="email" required className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="block text-sm font-medium">
                Role Selection
                <select name="role" defaultValue="standard" className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2">
                  <option value="standard">Standard</option>
                  <option value="power_user">Power User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Link href="/admin?tab=userManagement" className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
                  Cancel
                </Link>
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
                  Send Invite
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {params.modal === "editUserRoleModal" && editingUser ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md rounded-xl bg-panel p-6 shadow-lg">
            <h3 className="text-lg font-semibold">Edit User Role</h3>
            <form action={editUserRoleAction} className="mt-4 space-y-4">
              <input type="hidden" name="userId" value={editingUser.id} />
              <label className="block text-sm font-medium">
                User Email
                <input value={editingUser.email} readOnly className="mt-1 w-full rounded-md border border-slate-300 bg-slate-50 px-3 py-2" />
              </label>
              <label className="block text-sm font-medium">
                Role Selection
                <select name="role" defaultValue={editingUser.role} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2">
                  <option value="standard">Standard</option>
                  <option value="power_user">Power User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Link href="/admin?tab=userManagement" className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
                  Cancel
                </Link>
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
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
