/** The note at the end of every CI fix task. The files it names are advice for the builder, not files the task is about. */
export const CI_ROOT_NOTE =
  "CI runs the tests as root in the image, so a failure where code switches to the project's user (`process.getuid() === 0`) does not reproduce as the project's user. See AGENTS.md (writing tests) and tests/temp.ts.";
