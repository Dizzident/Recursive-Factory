# Page patterns

As the code implements them. Parts: [components.md](components.md).

## Shell

[Workspace layout](<../../app/(workspace)/layout.tsx>): a header (name, main navigation, "System Online" chip, avatar, email, Sign Out), an optional warning bar, `main` capped at `max-w-384` with `px-6 py-8`, and a status footer (DashboardScreen). The footer's latency, memory and version are fixed text copied from the mockup, not live values. The width cap has no mockup.

The [login page](<../../app/(auth)/login/page.tsx>) has no shell: one centred panel with corner marks (LoginScreen). It signs in with a password; the mockup shows a GitHub button.

## Navigation

- Main: [main-nav.tsx](../../components/main-nav.tsx), filtered by role, restricted items tagged `[ADMIN]` (DashboardScreen, AdminDashboardScreen). The open-attention count on Dashboard has no mockup. The current page is not marked; the mockups mark it.
- Project: breadcrumb, then [ProjectSubNav](../../components/project-sub-nav.tsx) with the active tab underlined (ProjectSessionsListScreen shows four tabs; Autonomy and Workflows have no mockup). The repository detail page has a breadcrumb and no sub-nav (ServiceRepositoryDetailScreen).

## List pages

Title and one-line subtitle, primary action on the right, a success or error message, filters, then cards, rows or a table, then the pager. Cards: [projects](<../../app/(workspace)/projects/page.tsx>) (ProjectListScreen), one to three columns. Table: [sessions](<../../app/(workspace)/projects/[projectId]/sessions/page.tsx>) (ProjectSessionsListScreen, which shows rows). Playbooks has no mockup.

## List and detail

A list beside the selected item, in a `lg:grid-cols-*` grid: [pipeline](<../../app/(workspace)/improvement-pipeline/page.tsx>) (ImprovementPipelineQueueScreen), [agents](<../../app/(workspace)/agents/page.tsx>) (AgentManagementScreen), [docs](<../../app/(workspace)/projects/[projectId]/docs/page.tsx>) (DocumentationWikiScreen). The selection is in the URL.

## Detail pages

A header panel (badges, title, description, actions), then stat cards, then sections (ProjectOverviewScreen, ServiceRepositoryDetailScreen). Deletion sits in a "Danger Zone" at the bottom or in settings (no mockup).

The [session runner](<../../app/(workspace)/projects/[projectId]/sessions/[sessionId]/page.tsx>) is one column; SessionRunnerScreen is full height with a side panel.

## Forms

One column in a panel; related fields in a `md:grid-cols-*` grid (SessionCreatorScreen, AdminDashboardScreen).

## Narrow screens

- Grids start at one column and widen at `md`, `lg` or `xl` (all mockups with grids).
- Wide tables and graphs scroll sideways (no mockup).
- Below `md` the main navigation, email and Sign Out are hidden and **nothing replaces them**. The mockups also hide the navigation and show no menu. This is a gap.
- Below `sm` the "System Online" chip is hidden (DashboardScreen).
- The header row does not wrap. Whether it fits on small screens was not checked.
