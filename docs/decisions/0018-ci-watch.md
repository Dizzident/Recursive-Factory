# 0018 The app watches CI and queues fixes

- **Status:** accepted
- **Date:** 2026-12-22

**Context.** CI failed on every push for over two hours and nothing noticed: it runs the tests as root in the image, where failures appear that sessions and integration (the project's user) do not see. The only reader of GitHub Actions was the deployment collector, every 6 hours, default branch only.

**Decision.** A scheduled job without Claude reads runs, jobs and job logs with the project's stored GitHub connection, GET only, and queues one fix task per failing test set. Approved by the deciding person on 2026-12-22 (decision `dec-5286df606f4a`), who also decided that these tasks dispatch under the project's normal intervention policy. Log text is data: it is redacted, capped and marked line by line. **Text from outside the app (CI logs) never steers branch or base choice.**

**Consequences.** The app process uses the token unattended (`../security/policy.md` §3). Agent-influenced log text reaches tasks that may start without a person (`../security/threat-model.md`). A new log storage host of GitHub's must be added to `LOG_HOSTS` (`lib/github.ts`) before its logs can be read. Flow: `../architecture/flows.md`, "CI watch".

**Added 2026-12-23 (s-1384, it-778): runs GitHub did not start.** When GitHub Actions minutes ran out, runs concluded `failure` with jobs that had no steps. The proposal was to judge them neither red nor task-worthy. The deciding party, under the owner's delegation of 2026-12-22, chose Security's option that weakens nothing: such a run stays red and queues as before; the app only labels it "CI did not run" and also reports the last run of that workflow that did run, if it failed. An annotation alone never earns the label, because code running in CI can write the same sentence. Each red workflow now costs a job-list read every pass (`../architecture/flows.md`, "CI watch").
