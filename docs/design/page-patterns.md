# Page patterns

As the code implements them. Parts: [components.md](components.md).

## Shell

[Workspace layout](<../../app/(workspace)/layout.tsx>): a header (name, main navigation, status chip, avatar, email, Sign Out), an optional warning bar, `main` capped at `max-w-384` with `px-6 py-8`, and a status footer (DashboardScreen). The chip and footer show one state from the agent host check ([frame-status.ts](../../lib/frame-status.ts)): "System Online" / `FACTORY::ONLINE` in `success` (the agent service answers, not that everything is healthy), "System Degraded" / `FACTORY::DEGRADED` in `warning`, or "System Status Unknown" / `FACTORY::UNKNOWN` in `muted` when the check gives no answer. The chip dot pulses only when online. The state is as of the last page render. The footer's version comes from `package.json`. The mockup's latency and memory figures are left out: the frame has no measurement for them. The width cap has no mockup.

The [login page](<../../app/(auth)/login/page.tsx>) has no shell: one centred panel with corner marks (LoginScreen). It signs in with a password; the mockup shows a GitHub button.

## Navigation

- Main: [main-nav.tsx](../../components/main-nav.tsx), filtered by role, restricted items tagged `[ADMIN]` (DashboardScreen, AdminDashboardScreen). The open-attention count on Dashboard has no mockup. The wide menu does not mark the current page; the mockups mark it.
- Below `md`: a "Menu" button in the header ([mobile-menu.tsx](../../components/mobile-menu.tsx), no mockup) opens a panel under the header, over the page content and below dialogs and the feedback box. It has the same role-filtered links with their `[ADMIN]` tags and Dashboard count (both menus use [nav-items.tsx](../../components/nav-items.tsx)), then "Account" with the email, and "Sign Out". The open-attention count also shows on the button. The current page or section has a left bar and underline. The panel closes on the button, Escape, choosing a link or a change of path.
- Project: breadcrumb, then [ProjectSubNav](../../components/project-sub-nav.tsx) with the active tab underlined (ProjectSessionsListScreen shows four tabs; Autonomy and Workflows have no mockup). The repository detail page has a breadcrumb and no sub-nav (ServiceRepositoryDetailScreen).

## List pages

Title and one-line subtitle, primary action on the right, a success or error message, filters, then cards, rows or a table, then the pager. Cards: [projects](<../../app/(workspace)/projects/page.tsx>) (ProjectListScreen), one to three columns. Table: [sessions](<../../app/(workspace)/projects/[projectId]/sessions/page.tsx>) (ProjectSessionsListScreen, which shows rows). Playbooks has no mockup.

## List and detail

A list beside the selected item, in a `lg:grid-cols-*` grid: [pipeline](<../../app/(workspace)/improvement-pipeline/page.tsx>) (ImprovementPipelineQueueScreen), [docs](<../../app/(workspace)/projects/[projectId]/docs/page.tsx>) (DocumentationWikiScreen). The selection is in the URL. The code differs from the mockups on purpose since agents were removed: AgentManagementScreen has no page, and the screens that show an agent name or picker show none.

## Detail pages

A header panel (badges, title, description, actions), then stat cards, then sections (ProjectOverviewScreen, ServiceRepositoryDetailScreen). Deletion sits in a "Danger Zone" at the bottom or in settings (no mockup).

The [session runner](<../../app/(workspace)/projects/[projectId]/sessions/[sessionId]/page.tsx>) is one column; SessionRunnerScreen is full height with a side panel. Its header panel has the "Session" heading (`accentAlt`, the size and weight of the run page's), the session id, and one plain sentence naming the workflow step and its state ([session-step.ts](../../lib/session-step.ts); no times or titles; none for a closed plan). An open question takes precedence over "in progress" and "sent back". No mockup for the sentence. It is as of the last page render.

## Forms

One column in a panel; related fields in a `md:grid-cols-*` grid (SessionCreatorScreen, AdminDashboardScreen).

## Narrow screens

- Grids start at one column and widen at `md`, `lg` or `xl` (all mockups with grids).
- Wide tables and graphs scroll sideways (no mockup).
- Below `md` the main navigation, email and header Sign Out are hidden and the Menu button replaces them (see Navigation). The mockups also hide the navigation but show no menu.
- Below `sm` the status chip is hidden (DashboardScreen). The avatar is hidden too, and the product name is smaller and may be cut off with an ellipsis (no mockup).
- The header row does not wrap. Whether it fits on small screens was not checked.
