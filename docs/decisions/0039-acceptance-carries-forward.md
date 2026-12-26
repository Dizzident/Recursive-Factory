# 0039. A person's acceptance carries forward to a later commit, only under conditions

- Status: accepted
- Date: 2026-12-24

## Context

After a person accepted finished work, the session could be sent back (for example to update onto `rf/integration`) and the same questions came to the person again for a commit that differed only by the merge, tests or renumbering. The project owner, a person, decided in chat on 2026-12-23 at about 16:15 UTC that an acceptance is reused only under qualifications, each case listed (decision `dec-98305919cc23`). This is a weakening of a check, and they accepted it as one.

## Decision

**It is switched off** (`acceptanceCarry.enabled` in `lib/autonomy/acceptance-carry.ts`) and stays off until it-812 (session s-1450, combining held work) is on `rf/integration`, because a reused acceptance can be held at the combining step again and again. While it is off nothing is compared, shown to Security or carried, and every acceptance is asked as before. Turning it on is a change to a protected file. The rest of this section says what happens when it is on. (Switched off by Claude acting as operator under the project owner's standing delegation of 2026-12-23; not a person's acceptance.)

The latest person-answered finished-work decision of the same session, when it was "accept", may stand for a later commit only when all of these hold (`lib/autonomy/acceptance-carry.ts`):

- The later commit's tree is the accepted commit merged with the verified `rf/integration` (no conflict), except for files under `tests/**` (not protected files, not links) and the session's own threat-model gap numbers, data schema version and decision record numbers, rewritten exactly. Every other difference, in any file, asks.
- Git does not rehash what it reads, so `git fsck` checks every object in the repository before and after the comparison, and the diffs ignore the repository's diff settings and attributes.
- `rf/integration` is verified: it is where the app's own last merge left it (metadata the app's database holds).
- A Security owner reviewed the work, approved it itself, was shown all it had to judge, answered `no_new_weakening` with a reason about what changed, and found no weakening in a file the accepted decision did not show.
- No owner is unavailable or asks for changes, the checks pass, the agent did not ask for a person, no instruction change waits, no owner finds that the work does something a hard stop covers, and a person has not sent the work back after the merge review or kept it out.

It replaces one question of finished work: the Security owner's escalation. Every other question is asked as before, so a policy that asks a person for every acceptance still does, and an escalation by the Architect, the Quality Manager or any owner other than Security asks, whatever its reason.

Work whose diff against the base branch (`rf/integration`, the branch it would be combined into, as the owners' review measures it) touches a protected file, or whose changed files cannot be told, is not carried at all: the person is asked as before. A carried acceptance is not a person's acceptance of the new commit, so the merge into `rf/integration` would hold such work with only "Send it back" or "Keep it out"; an accepted answer lets it be combined.

Each carried acceptance is an audit entry, an attention item and a line of the daily digest, with the commits compared.

It is not recorded as a person's acceptance of the new commit, so the review of the merge into `rf/integration` still runs in full.

## Consequences

- Known limit: the review of the merge asks the owners again, and where Security's escalation comes from the same change it escalates there too. The carried work is then held with only "Send it back" or "Keep it out", although asking at finished work would have offered "Accept the work". Seen with a change-log line saying weakening (since 0053 only where that line is not cleared). Keeping protected files out of the carry does not cover this.
- A merge conflict, or `rf/integration` moved by anything but the app, asks, as does a second session taking the same number where the merge conflicts.
- Acceptances given only in chat, and decisions stored before this one (no commit recorded), are never carried.
- Without a Security owner's review of the work, nothing is carried.
- A model judges what changed, and the repository can be written during the check (threat-model gap 65).
- Changes to gate code, `docs/security/policy.md` or the host safety list are never carried.
