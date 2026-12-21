"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { loginWithInternalOAuth, safeNextPath } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";

const logger = getLogger("auth.login");

export async function loginAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/login#login" }, async (_requestLog, setMeta) => {
    const identifier = String(formData.get("identifier") || "").trim().toLowerCase();
    const password = String(formData.get("password") || "");
    const next = safeNextPath(String(formData.get("next") || ""));
    if (!identifier || !password) {
      setMeta({ reason: "missing_credentials" });
      redirect("/login?error=invalid_credentials");
    }

    const user = await loginWithInternalOAuth(identifier, password);
    if (!user) {
      // Never log the password; the identifier helps spot brute-force attempts.
      setMeta({ reason: "invalid_credentials", identifier });
      redirect(`/login?error=invalid_credentials${next ? `&next=${encodeURIComponent(next)}` : ""}`);
    }

    setMeta({ userId: user.id });
    redirect(next ?? "/dashboard");
  });
}
