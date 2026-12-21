"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { changeUserPassword } from "@/lib/mock-db";

const logger = getLogger("workspace.account");

export async function changePasswordAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/account#changePassword" }, async (_requestLog, setMeta) => {
    // Always the signed-in user: the target account never comes from the form.
    const user = await requireSessionUser();
    setMeta({ userId: user.id });

    const currentPassword = String(formData.get("currentPassword") || "");
    const newPassword = String(formData.get("newPassword") || "");
    const confirmPassword = String(formData.get("confirmPassword") || "");
    if (newPassword !== confirmPassword) {
      setMeta({ reason: "password_mismatch" });
      redirect("/account?error=password_mismatch");
    }

    const result = changeUserPassword({ userId: user.id, currentPassword, newPassword });
    if (!result.ok) {
      setMeta({ reason: result.error });
      redirect(`/account?error=${result.error}`);
    }
    redirect("/account?changed=1");
  });
}
