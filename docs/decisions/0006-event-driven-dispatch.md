# 0006 Event-driven dispatch with a fallback timer

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** A fixed 30-minute dispatch job left work waiting and checked when nothing had changed.

**Decision.** State changes emit events that run a debounced pass per project; an adaptive timer (3 to 60 minutes) covers lost events (`lib/dispatch/controller.ts`, `events.ts`, `cadence.ts`).

**Consequences.** Code that changes what the queue can do must emit an event. Listeners live on `globalThis`. The dispatcher's decision uses no Claude call.
