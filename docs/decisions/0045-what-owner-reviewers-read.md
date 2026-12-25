# 0045. What owner reviewers read

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** An owner's review of finished work could be started in a folder that had moved on since the checks, or, when the session's folder was missing, in another tree (the integration worktree or the shared checkout). It then reported existing files as missing or judged content it had not seen (it-599).

**Decision.** For finished work (`reviewChangeAsOwner`, `lib/playbooks/owner-review.ts`, called without a folder of the caller's own):

- The run is started in the session's working directory only when, as the project user, HEAD is the judged commit and `git status` shows nothing, checked before and after the run. The reviewer is told the commit.
- Otherwise no other folder is used: the owner is `unavailable`, so a person is asked. After every run the folder is checked again. If it did not pass, an approval or a change request is not counted (the owner is `unavailable`), no chat concern or instruction proposal is kept from the answer, and nothing any owner asked for is sent back: a person is asked and reads the requests there.
- The review of a merge into `rf/integration` names its own folder and is unchanged.

**Not built.** A throwaway copy of the judged commit per review, with instruction files and owner documents at the accepted version (`code/<projectId>/review-checkouts/`), was proposed. It is a weakening in part: a new folder every process of the project user can reach and write, without submodule contents. No person has accepted it.

**Consequences.** A person is asked where a review used to run on another tree. The folder is live and the check has limits (`../security/threat-model.md`, gap 76); the branch's instruction files and owner documents are what the reviewer finds there.
