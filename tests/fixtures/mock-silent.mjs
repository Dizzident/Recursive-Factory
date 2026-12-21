#!/usr/bin/env node
// A "Claude" that reads its input and never answers: no init, no conversation id, no result.
process.stdin.resume();
setInterval(() => undefined, 1000);
process.on("SIGTERM", () => process.exit(0));
