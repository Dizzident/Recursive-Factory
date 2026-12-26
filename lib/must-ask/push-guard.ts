/**
 * What the one process that holds a GitHub key may push: named branches, one commit onto the next. Git itself refuses a
 * push that would drop commits unless it is forced, so refusing every way to force one keeps GitHub's history, `main`
 * and `rf/integration` included. An allow list: an option it does not know is refused.
 */
const OPTIONS = new Set(["--no-verify", "--no-follow-tags", "--quiet", "-q", "--porcelain", "--atomic"]);
/** `<what>:refs/heads/<branch>`: no `+`, no wildcard and no empty source, which would delete the branch. */
const PLAIN_REFSPEC = /^[A-Za-z0-9][\w./-]*:refs\/heads\/[\w./-]+$/;
/** Options of git itself whose value is the next argument. */
const VALUE_FOLLOWS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--attr-source"]);
const HIDDEN = /^(?:alias\.|include\.|includeif\.|remote\..*\.(?:mirror|push)\b)/i;
/** Commands other than `push` that write to a remote. */
const OTHER_WRITERS = /^(?:send-pack|http-push|remote-https?|remote-ext|remote-fd|subtree|svn|p4|lfs)$/;

export function assertNoForcedPush(args: readonly string[]): void {
  const refuse = (why: string): never => {
    throw new Error(`Refusing to push: ${why}. The app only adds to what is on GitHub.`);
  };
  let at = 0;
  for (; at < args.length && args[at].startsWith("-"); at += 1) {
    // An alias would give a push another name, another file can hold one, and a mirror overwrites every branch.
    if (/^-c$/.test(args[at]) ? HIDDEN.test(args[at + 1] ?? "") : /^--config-env/i.test(args[at]) || (args[at].startsWith("-c") && HIDDEN.test(args[at].slice(2)))) refuse("a git alias or other settings are set");
    if (VALUE_FOLLOWS.has(args[at])) at += 1;
  }
  const command = args[at];
  if (OTHER_WRITERS.test(command ?? "")) refuse(`"${command}" writes to a remote`);
  if (command !== "push") return;
  const rest = args.slice(at + 1);
  const unknown = rest.find((arg) => arg.startsWith("-") && !OPTIONS.has(arg));
  if (unknown) refuse(`"${unknown.split("=")[0]}" is not allowed`);
  const [remote, ...refspecs] = rest.filter((arg) => !arg.startsWith("-"));
  if (!remote || !refspecs.length) refuse("it does not say which branch");
  if (!refspecs.every((refspec) => PLAIN_REFSPEC.test(refspec))) refuse("a branch would be overwritten or deleted");
}
