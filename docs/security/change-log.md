# Security change log

Owner: Security. Accepted security changes, newest first, one line each: date, session id, what changed in plain words, why it is acceptable (`recordSecurityChanges`, `lib/playbooks/owner-review.ts`).

- 2026-12-22, s-1234: `rolldown` added as a dev dependency in `package.json` (`package-lock.json` drops the `peer` flag from the `rolldown` and `@oxc-project` packages and their platform binaries; same versions); acceptable because only `scripts/build-agent-host.mjs` uses it, at image build (and in tests of that build), and no runtime code imports it.
- 2026-12-22, s-1226: new development dependencies for lint and component tests (`eslint`, `jsdom`, `@babel/core`, `eslint-plugin-react-hooks`, `globals` and related lint packages); acceptable because they are dev-only in `package.json` and no runtime code imports them.
- 2026-12-22, s-1230: playbook workflows added (new actions, pages and a stream route, each checking access itself; delivery and release edits need another administrator; step text redacted; app-only links); also records the `AGENTS.md` rule to reuse `lib/mock-db.ts` helpers with their hashing, encryption and redaction (it-543); acceptable because workflow steps only call existing services.
- 2026-12-22, s-1232: the security documents (policy, threat model, host safety list, this log) were created from the code; documentation only, no behaviour changed; known gaps are listed in `threat-model.md`.
