# 0016 Narrower repeat and version-bump reviews, wider Security coverage

- **Status:** accepted (amends `0005-owner-review-by-area.md`)
- **Date:** 2026-12-22

**Context.** Second review rounds asked again for tests that existed, and the Architect's reviews cost far more than Security's. `lib/mock-db.ts` holds password hashing and stored secrets but only the Architect reviewed it.

**Decision.** (1) Reviewers of work that was sent back see the previous requests and the session's reply, as quoted data, and may drop a request only after finding the evidence themselves. (2) Security also reviews finished work that changes `lib/mock-db.ts`; a change-log task for that file alone is queued only when the diff touches hashing, encryption or redaction. (3) As an exception to "all matching owners must approve", the Architect does not review a change whose only file in its area is a `package.json` edit that moves version strings of existing dependencies, when Security reviews it. A cheaper Architect model and a lower budget were proposed and declined: both stay as they were.

The deciding person accepted as weakenings, on 2026-12-22 (decision `dec-b588b7c6ea22`): (1) (its item (d)), the missing change-log task in (2) (item (a)) and (3) (item (c): "no Architect review for version-only package.json edits: accepted as a weakening"). The declined proposal is its item (b).

**Consequences.** Rules and limits are in `../OWNERS.md`. A dependency version bump no longer gets a design review.

**Amendment, 2026-12-24 (s-1441).** Reviewers shown a previous round are asked to begin a request that reverses one shown there with "Reverses an earlier request:" and to say why. Every reviewer of finished work or of a merge is asked to quote in the request the requirement or approval-note wording it relies on. Both are prompt text: no code reads the mark or enforces either request. Two wider forms were planned as weakenings and are not built; no person accepted them: (a) a block with the requests of send-backs before the last one, without replies, in finished-work review prompts; (b) approval notes appended to the owner hand-back.

