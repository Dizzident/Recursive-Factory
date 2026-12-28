**What the last look at the join 68f567bb found and left open** (written down by the operator on 2026-12-28, on the lead operator session's list; found by an independent reviewer with probes of their own, in their words below; the commit that adds this file neither reproduced nor changed them; not accepted by a person). One line each:

- A group of a single step loses its undo where the comparison behind it did not finish (`revertSet`, `lib/must-ask/main-door.ts`).
- After a second no to the same change, an agent's undo task that was closed is used again (`handToAgent`, `lib/must-ask/main-door.ts`).
- A later yes does not close the agent's undo task (`yesEndsNoes`, `lib/must-ask/main-door.ts`; `endForYes`, `lib/must-ask/held-noes.ts`); only a "Yes, the change stays out" closes such tasks (`closeAgentUndosOnRest`).
- Callers of the must-ask reading outside the door to main read 40 times the old budget, without a pause (the limits in `lib/must-ask/source.ts`).
- After the live app goes back to fd35454b, an "Undo it" given in the day's question is only recorded, not carried out.
