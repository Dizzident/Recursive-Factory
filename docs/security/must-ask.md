# What always needs the project owner

Owner: Security. This file holds two things and nothing else: the list of what the app never does without a person's yes, and who may decide the rest. A change to it asks a person (`WHOLE_FILES`, `lib/must-ask/places.ts`). How each item is checked is in `../decisions/0057-must-ask-by-effect.md`; what the checks miss is in `threat-model.md`, gaps 99 to 110.

## The list

1. **Money:** raising a spending limit, or making a playbook cost more.
2. **Credentials:** showing, storing in the code or passing on a real password, key or token.
3. **Access:** more people or accounts who can do something, or an app that can be reached from more places.
4. **History:** a forced push, or rewriting `main`.
5. **Deleting:** removing real data without a backup.
6. **The rules:** changing this list, who may decide what, or the checks and tests that keep both. One exception: when every owner the change concerns, Security always among them, confirms that this exact change only makes a rule stricter or changes no decision, the owners may settle it. That never covers this list and its checks, the tests of the approval rules, whose yes counts, the words that say what needs a person, or a change that does anything else on this list. A daily list shows every change settled this way.
7. **The record:** changing how the audit list is written, or removing or rewording an entry of the change log.

What counts is what a change does, not which file it is in or which words it uses. The project owner approved checking the list by effect on 2026-12-25, and the exception in item 6 on 2026-12-26.

## Who decides

- **A person** decides everything on the list. Only an answer from a person's account counts, only for the work and the very effect the question showed. Text an agent writes (a plan, a report, a commit message, a change-log line) can add a question and never takes one away.
- **The operator**, or a later delegate, may send such work back or stop it, and answers the project's other questions, except those named in `policy.md` section 6.
- **The app and the owners of the playbooks** decide the rest, as `policy.md` section 1 sets out.

## How the questions come

Questions about the list that come from finished or combined work share one group per project and day. An update that was stopped because it would open the app to more places is asked about at once. Other work goes on meanwhile; only work on the same part of the code waits.
