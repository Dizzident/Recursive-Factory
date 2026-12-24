# Wording

The users may not be developers. Say what happened and what to do, in short sentences.

## Voice

- Plain words. No internal ids, rule names or error codes where a sentence will do. No mockup.
- The terminal flavour (`PROJECT_REGISTRY`, `WELCOME_BACK, COMMANDER.`, `FACTORY::ONLINE`) is for a few page titles and chrome, as in ProjectListScreen and DashboardScreen. Do not add it to buttons, errors or questions.
- Mockup titles such as `SESSION_HISTORY` (ProjectSessionsListScreen) became plain titles ("Sessions") in code. New pages use plain titles (no mockup).

## Capitals

- Write titles, buttons and labels in Title Case ("Save Settings"); CSS makes them uppercase (ProjectListScreen). Code also has sentence case ("Check the queue now", "Run now"); prefer sentence case only for a longer phrase.
- Sentences have normal capitals and a full stop.

## Buttons

Verb first, naming the thing: "Start Session" (SessionCreatorScreen); "Delete Repository" and "Propose Plan" are taken from the code. While waiting, the same verb with "…": "Saving…", "Pushing…" (no mockup). Some code still uses three dots: the delete dialogs, the [sign-in terminal](../../app/components/claude-auth-terminal.tsx) and the empty [chat](../../app/components/claude-chat.tsx) message. A dialog's other button is "Cancel" (AgentManagementScreen; the new project dialog says "Abort", as ProjectListScreen does).

## Statuses

One label per status, defined once: [session-status.ts](../../lib/session-status.ts) and [playbooks/view.ts](../../lib/playbooks/view.ts). Do not print raw values such as `stopped_budget`. Some lists still show raw values (investigation, workflow run and pipeline statuses). No mockup.

## Empty states

A short title and one sentence on why it is empty or what happens next: "Nothing needs you" in [decision-panel.tsx](../../components/decision-panel.tsx), "All clear" in [attention-panel.tsx](../../components/attention-panel.tsx). A filtered list says nothing matches. No mockup for the text, except InvestigationViewScreen's "Awaiting Input".

## Errors

Say what failed and the next step, as the create-project messages do in the [projects page](<../../app/(workspace)/projects/page.tsx>). Never show secrets. "Check inputs and try again" without naming the field, and raw error values from the address bar shown as text, are to be avoided. The pipeline, playbook and Admin pages take their sentences from [error-messages.ts](../../lib/error-messages.ts): the address carries codes only. Still to fix, each printing part of the address: Workflows ("Not done: …"), the Dashboard (`decisionError`), the project page (`ask_…`) and the success line of the playbook pages (`toast`). No mockup.

## Questions to the user

State the question, why the app asks, and what each option does ([decision-panel.tsx](../../components/decision-panel.tsx)). No mockup.
