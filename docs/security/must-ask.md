# What always needs the project owner

Owner: Security. This file holds two things and nothing else: the list of what the app never does without a person's yes, and who may decide the rest. A change to it asks a person (`WHOLE_FILES`, `lib/must-ask/places.ts`). How each item is checked is in `../decisions/0057-must-ask-by-effect.md`, and where it is asked in `../decisions/0062-must-ask-at-the-door-to-main.md`; what the checks miss is in `threat-model.md`, gaps 101 to 117.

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

- **A person** decides everything on the list. Only an answer from a person's account counts, and only for the very effect the question showed, wherever that effect comes up again unchanged. Text an agent writes (a plan, a report, a commit message, a change-log line) can add a question and never takes one away.
- **The operator** may send such work back, stop it or have it undone. A later delegate may send it back or stop it, and answers nothing about work that waits before `main`. Both answer the project's other questions, except those named in `policy.md` section 6.
- **The app and the owners of the playbooks** decide the rest, as `policy.md` section 1 sets out.

## How the questions come

Finished work is asked about only what is out as soon as its branch is pushed, which accepting it does: a secret in the code, or a file that cannot be read. What takes effect before `main` moves (documents under `docs/`, `AGENTS.md` and the agents' settings, what the app's checks run, the build the operator runs before it moves `main`, a secret in the code, and anything that cannot be read) holds the merge into `rf/integration` until the owner answers, in the day's one question below, which also holds it (in the next day's when that day's was answered already). Everything else, workflow files and deploy scripts included, is combined and waits before `main` and any deploy; it is asked about once a day in one question that lists each group of merges that brought it in, with a yes to all and a no to each one, and an undo the owner asks for is made by the app on `rf/integration`. These questions share one group per project and day. An update that was stopped because it would open the app to more places is asked about at once. Other work goes on meanwhile.
