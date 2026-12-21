/**
 * Starts the application runtime (scheduler, playbook templates, background-job recovery) when the server boots, so
 * scheduled playbooks run after a restart even if nobody opens the app. Pages and routes still call
 * ensureApplicationRuntimeStarted(); it runs once per process.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }
  const { ensureApplicationRuntimeStarted } = await import("@/lib/startup");
  ensureApplicationRuntimeStarted();
}
