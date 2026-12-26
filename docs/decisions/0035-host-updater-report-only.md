# 0035. The host updater only reports

- Status: superseded by `0061-unattended-updates.md` (2026-12-26): the project owner accepted (A) and (B) below
- Date: 2026-12-23

## Context

The operator deploys by hand. Task it-785 asked for a script on the server that, every 15 minutes, moves `main` to the checked integration head, deploys it, checks health and rolls back. The operator reported that the project owner had accepted this in chat on 2026-12-23 at about 16:15 UTC; no record of that message is in the repository or the decision log, so it does not count as an acceptance here. Security asked for a person to decide the two weakenings.

## Decision

- The updater (`scripts/host-updater.sh`) **only reports**. It holds no build, fetch, backup, main-move or deploy code, and no switch that would turn any on.
- **Not accepted by a person: (A) unattended deploy**, root on the server building, testing and deploying code that agents wrote.
- **Not accepted by a person: (B) `main` moving with no person.** `0003-worktrees-and-integration-branch.md` stands: a person merges into the default branch.
- The app gets one new thing: a read-only mount of the folder the updater writes its report into (`./.data/updater-status`). This is a small weakening (a new read path from the host into the app; it holds no secrets). It was decided by Claude acting as operator under the project owner's standing delegation of 2026-12-23, **not accepted by a person**.
- The plan was approved in this form by Claude acting as operator under the same delegation, which is not a person's acceptance.

## Consequences

- A person still deploys, and records the deployed commit with `host-updater.sh --record-deployed` (`../HOST_UPDATER.md`).
- Root on the server now runs a new script on a timer, which reads the app's answer and runs git in the deploy checkout (`../security/threat-model.md`, gaps 60 and 61).
- To accept (A) or (B) later, a person records that in this folder; the code for it is then new work with its own review.
