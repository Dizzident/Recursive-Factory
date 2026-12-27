# Components

What to reuse, and where it is not yet shared. Colour and type: [design-system.md](design-system.md). Wording: [wording.md](wording.md).

## Buttons

Utilities in [app/globals.css](../../app/globals.css); there is no button component.

| Utility | Use | Mockup |
| --- | --- | --- |
| `rf-button-primary` | the main action of a form or section | ProjectListScreen |
| `rf-button-secondary` | other actions, cancel, pager | ProjectOverviewScreen |
| `rf-button-critical` | a large, one-off start (initialize, edit playbook) | ProjectListScreen (glow) |
| `rf-input` | inputs, selects, textareas | ProjectListScreen, AdminDashboardScreen |

- A submit that waits on the server uses [PendingSubmitButton](../../components/pending-submit-button.tsx), which disables itself and changes its label. No mockup. Many forms still use a plain button.
- The three button utilities and `rf-input` share the keyboard focus ring described in [accessibility.md](accessibility.md).
- A disabled `rf-button-*` is faded (60% opacity), has a `not-allowed` pointer and does not change on hover; a disabled PendingSubmitButton shows the `wait` pointer instead, whether it is waiting or the page disabled it. A page that adds its own hover colour to a button that can be disabled writes it as `not-disabled:hover:…`. SessionCreatorScreen draws its disabled start button flat grey instead; the shared look is faded. Buttons that use none of these utilities are disabled-styled only where a page adds it.
- A destructive button has a `danger` border and text and fills on hover (ImprovementPipelineQueueScreen). No utility: the classes are repeated.

## Forms

- The label sits above the control, inside `<label>` (ProjectListScreen).
- Errors and results show as a bordered message above the form, `success`, `warning` or `danger` with a 10% fill. No mockup, no shared component.

## Cards and panels

- `rf-panel`, often with `rf-clip`; inner cards are black with `border-neutral-900` (DashboardScreen).
- Stat cards: small uppercase title and a large number (DashboardScreen, ProjectOverviewScreen). No shared component.
- The Dashboard's "What the app is doing now" panel ([now-panel.tsx](../../components/now-panel.tsx)): one line per thing that runs or waits, with a dot in `success` (pulsing, as the running row of DashboardScreen), `warning` or `danger`. Someone's own words (a hold's reason, a question's title) sit in a muted quoted line below. A task's title, a regular check's name or an owner's name inside a sentence is redacted, cut short and, for titles and checks, in double quotes, with its own double quotes made single so it cannot close a quote. Lines about a hold, a pause, plans to start or sessions in planning link to where a person acts on them. The sentences are in [now.ts](../../lib/dashboard/now.ts). No mockup for the panel itself.

## Tables

Used on sessions, users, playbooks and the autonomy rules: full width, left aligned, muted header, row dividers, wrapped in `overflow-x-auto`. The only table mockup is in DocumentationWikiScreen; ProjectSessionsListScreen shows rows, not a table. See the [sessions page](<../../app/(workspace)/projects/[projectId]/sessions/page.tsx>). No shared component.

## Badges

- [SessionStatusBadge](../../components/status-badge.tsx) and [PlaybookRunStatusBadge](../../components/playbook-status-badge.tsx): bordered, 20% fill, uppercase `text-[10px]`. No mockup for this shape.
- A session the app closed before it started shows a grey "Closed" badge (`border-neutral-700`, `muted` text, no fill), not the red "Failed" one. Its page has a matching grey left-bar banner with one sentence on why ([session-status.ts](../../lib/session-status.ts)). No mockup.
- A failed session that a person rejected or stopped shows a grey "Rejected" or "Stopped" badge in the same style, and a grey left-bar banner with one fixed sentence that names nobody and a neutral "Retry Session" button ([session-status.ts](../../lib/session-status.ts)). "Mark Failed" and its input are not shown. No mockup.
- After a Stop answered on the Dashboard: "Stopped" is a bordered success message; a session that had already failed or completed, or is closed, gets a bordered warning that says so. No mockup.
- Project and repository status badges are solid fills written inline (ProjectListScreen).
- A new status reuses these shapes, and its label comes from one place (no mockup).
- A plan the app closed before it started (gave way, or split) reads "Closed", not "Failed": a grey `neutral-700` border, `muted` text and no fill, with a matching banner of one sentence and its own Status filter option. Labels and sentences are in [session-status.ts](../../lib/session-status.ts). No mockup.

## Filters and pagers

[ListFilters](../../components/list-filters.tsx) and [ListPager](../../components/list-pager.tsx). Filters live in the URL; the pager shows First, Previous and Next only when needed. No mockup: ProjectSessionsListScreen and ImprovementPipelineQueueScreen show filter buttons. The admin feedback list has its own filter form ([admin page](<../../app/(workspace)/admin/page.tsx>)).

## Tabs

A bordered bar; the active tab is filled with `accent`. Used on admin, repository detail and pipeline status. Mockups underline admin and repository tabs (AdminDashboardScreen, ServiceRepositoryDetailScreen) and fill pipeline filters (ImprovementPipelineQueueScreen). No shared component.

## Dialogs

A dimmed full-screen layer with a centred `rf-panel`, a title and Cancel or Close (ProjectListScreen, AdminDashboardScreen, AgentManagementScreen). Most open from a `?modal=` parameter. Use [Dialog](../../components/dialog.tsx) for every pop-up that blocks the page, with `closeHref` (the Cancel or Close target) or `onEscape`; its keyboard rules are in [accessibility.md](accessibility.md). The feedback box does not block the page and does not use it. Delete dialogs ([project](../../components/project-delete-dialog.tsx), [repository](../../components/repository-delete-dialog.tsx)) require typing the name (no mockup).

## Decision and attention panels

[DecisionPanel](../../components/decision-panel.tsx) is the only place the app asks the user for something; it has a `warning` border, the question, the reason, a boxed "Advice" section (so quoted agent or owner words cannot pass for the app's advice) and one form per option. [AttentionPanel](../../components/attention-panel.tsx) lists information with Acknowledge and Dismiss; a `warning` label "Only you" and "What you have to do" mark one of the app's own notices that only the user can act on, listed in a panel "Only you can do these"; a playbook's notice says "Reported by the playbook …"; later reports in other words are always open, newest first, and "What happened to it" is collapsed; what an agent wrote in a digest or a failed run's notice stands in a frame of its own; the notice that lists a playbook's other notices has no buttons. No mockup for either.

## Live log tool rows

[ToolCallDisplay](../../app/components/tool-call-display.tsx): a closed `details` with a `neutral-700` border and muted text (no mockup; SessionRunnerScreen shows a terminal). The summary is one truncating line with the tool's name only: no command or path. Opened, it shows the input, then "Output". While a call has no output its summary and body say "Waiting for output"; once its turn or process has ended they say "No output recorded". An output with nothing in it reads "Empty output.", and one whose call is not loaded is its own row headed "Output".

## Empty, loading and error states

- Empty: [EmptyState](../../components/empty-state.tsx), dashed border, title and one sentence (ImprovementPipelineQueueScreen, InvestigationViewScreen). The sessions list shows it in place of the table, with separate text for no sessions and for a filter that matches none ([sessions page](<../../app/(workspace)/projects/[projectId]/sessions/page.tsx>); no mockup). Short lists often use a muted line instead.
- Loading: a pulsing accent line for background work ([investigations](<../../app/(workspace)/investigations/page.tsx>)), with `AutoRefresh`. SessionRunnerScreen has a pulsing terminal line; no other mockup.
- Route loading and error: [loading.tsx](<../../app/(workspace)/loading.tsx>) and [error.tsx](<../../app/(workspace)/error.tsx>). No mockup. Loading is `rf-panel` blocks with a screen-reader "Loading"; the error is a `danger` box with a fixed sentence and Retry.
- Failure in a page: a `border-l-4` `danger` block with what to do next (SessionRunnerScreen).

## Feedback, chat and workflow views

No mockup for [feedback-widget.tsx](../../components/feedback-widget.tsx) or the [workflow graph](../../app/components/workflows/workflow-graph.tsx). The [session chat](../../app/components/claude-chat.tsx) follows SessionRunnerScreen loosely.
