/**
 * What the one process that holds a GitHub key may push: named branches, one commit onto the next. Git itself refuses a
 * push that would drop commits unless it is forced, so refusing every way to force one keeps GitHub's history, `main`
 * and `rf/integration` included. An allow list: an option it does not know is refused.
 */
const OPTIONS = new Set(["--no-verify", "--no-follow-tags", "--quiet", "-q", "--porcelain", "--atomic"]);
/** `<what>:refs/heads/<branch>`: no `+`, no wildcard, and no empty source or one of zeros only, which delete the branch. */
const PLAIN_REFSPEC = /^(?!0+:)[A-Za-z0-9][\w./-]*:refs\/heads\/[\w./-]+$/;
/** The settings the app gives a push, as `HARDENING_ARGS` (lib/git-runtime.ts) has them; `tests/must-ask-push.test.ts` compares the two. */
export const PUSH_SETTINGS: ReadonlySet<string> = new Set([
  "core.hooksPath=/dev/null",
  "core.fsmonitor=false",
  "credential.helper=",
  "core.askPass=/bin/false",
  "protocol.allow=never",
  "protocol.https.allow=always",
  "protocol.file.allow=user"
]);
/** An alias would give a push another name, and another settings file can hold one. */
const HIDDEN = /^(?:alias|include|includeif)\./i;
/** Commands other than `push` that write to a remote. */
const OTHER_WRITERS = /^(?:send-pack|http-push|remote-https?|remote-ext|remote-fd|subtree|svn|p4|lfs)$/;

export function assertNoForcedPush(args: readonly string[]): void {
  const refuse = (why: string): never => {
    throw new Error(`Refusing to push: ${why}. The app only adds to what is on GitHub.`);
  };
  const settings: string[] = [];
  let at = 0;
  for (; args[at]?.startsWith("-"); at += 2) {
    // Any other option of git itself could run another program in its place, or another repository's settings.
    if (args[at] !== "-c") refuse(`"${args[at].split("=")[0]}" is not allowed before the command`);
    settings.push(args[at + 1] ?? "");
  }
  if (settings.some((setting) => HIDDEN.test(setting))) refuse("a git alias or another settings file is set");
  const command = args[at];
  if (OTHER_WRITERS.test(command ?? "")) refuse(`"${command}" writes to a remote`);
  if (command !== "push") return;
  if (!settings.every((setting) => PUSH_SETTINGS.has(setting))) refuse("a setting is given that the app does not use, and it could send the push elsewhere or change what it does");
  const rest = args.slice(at + 1);
  const unknown = rest.find((arg) => arg.startsWith("-") && !OPTIONS.has(arg));
  if (unknown) refuse(`"${unknown.split("=")[0]}" is not allowed`);
  const [remote, ...refspecs] = rest.filter((arg) => !arg.startsWith("-"));
  if (!remote || !refspecs.length) refuse("it does not say which branch");
  if (!refspecs.every((refspec) => PLAIN_REFSPEC.test(refspec))) refuse("a branch would be overwritten or deleted");
}
