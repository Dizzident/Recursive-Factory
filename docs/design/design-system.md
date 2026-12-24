# Design system

The look is a dark terminal: black, thin accent borders, monospace, square corners. Tokens and `rf-*` utilities are defined in [app/globals.css](../../app/globals.css); use them instead of new values. Written from the code and the mockups in `screens/**`, not from rendered pages.

## Mockups and code differ in colour

The mockups use pink (`#EC4899`) as the accent ([DashboardScreen](../../screens/DashboardScreen.tsx) and others), and [SessionRunnerScreen](../../screens/SessionRunnerScreen.tsx) adds a blue (`#4A6FA5`). The code uses cyan (`accent`) and a light blue (`accentAlt`). The cyan accent is the project owner's decision: commit 966472e (2026-02-21, "style: switch interface accent from pink to neon blue"), which also changed `accentAlt` from `#4A6FA5` to light blue. The code tokens are the source for colour; the mockups stay the source for layout and hierarchy. Changing either side needs a person.

## Colour

| Token | Use | Source |
| --- | --- | --- |
| `bg` | page, inputs, inner cards | mockups (black), e.g. DashboardScreen |
| `panel`, `panelSoft` | panels, header bars, footer | mockups (`#111111`) |
| `text`, `muted` | body text; secondary text | mockups use `#F5F5F5` with opacity; `muted` has no mockup |
| `accent` | borders, headings, labels, links, primary action | mockup accent, recoloured |
| `accentAlt` | the session runner and agent host | SessionRunnerScreen, recoloured |
| `success`, `warning`, `danger` | state only | DashboardScreen, InvestigationViewScreen |
| `border` | light dividers above danger zones | no mockup |

- State colour always comes with a word or symbol (no mockup as a rule; the mockups do it).
- A running (`executing`) session is green (`success`) where its status is coloured, as in [DashboardScreen](../../screens/DashboardScreen.tsx). [ProjectSessionsListScreen](../../screens/ProjectSessionsListScreen.tsx) shows amber; keep green. This is for sessions only: other running things are not all green (running investigations on the Dashboard are amber). A stalled session on the Dashboard stays amber.
- Inner cards and table rows are separated by `border-neutral-900` (mockups use `#111111` borders).

## Type

- One monospace family for everything, set on `body` (all mockups: JetBrains Mono). The app does not load the font, so a device without it gets a fallback.
- Page title: `font-bold uppercase tracking-wider`, `text-3xl` or `text-2xl` (mockups: `text-3xl`; `text-2xl` has no mockup). The project title is `text-4xl` (ProjectOverviewScreen).
- Section heading: `text-lg uppercase tracking-wider text-accent` (DashboardScreen).
- Field labels and buttons: `text-xs uppercase tracking-wider` (ProjectListScreen).
- Body: `text-sm`. Metadata and badges: `text-xs` or `text-[10px]` (DashboardScreen).

## Spacing

- Page sections: `space-y-6` (dashboard and projects use `space-y-8`). No mockup for the exact step.
- Panel padding: `p-5` or `p-6` (DashboardScreen: `p-6`).
- Grid and row gaps: `gap-2` to `gap-6` (DashboardScreen: `gap-6`, `gap-8`).

## Shape, border and glow

- Panels: `rf-panel` (1px accent border, panel fill) (all mockups).
- `rf-clip` cuts the bottom-right corner: cards and dialogs (DashboardScreen, ProjectListScreen). Code is not consistent: many panels omit it.
- Corners are square (all mockups, with the exceptions below). The mockup exceptions:
  - round (`rounded-full`): status dots, avatars and icon circles (DashboardScreen, InvestigationViewScreen);
  - slightly rounded: the sign-in button (LoginScreen), a status badge (AdminDashboardScreen), chat avatar squares and the "Following Tail" chip (SessionRunnerScreen), the table frame and header tabs (DocumentationWikiScreen).
- Outside those cases, `rounded-*` is a departure. Do not copy the exceptions to other elements (no mockup behind that).
- Glow is for emphasis, in the accent or action colour. The mockups put it on:
  - dialogs and their main buttons (ProjectListScreen, AdminDashboardScreen, AgentManagementScreen);
  - main action buttons (ProjectOverviewScreen, SessionCreatorScreen, ImprovementPipelineQueueScreen, AdminDashboardScreen's save button);
  - the active project tab (ProjectSessionsListScreen) and the selected agent card (SessionCreatorScreen);
  - the sign-in panel, and the sign-in button on hover (LoginScreen);
  - the approve button on hover and the focused input (SessionRunnerScreen).
- Ordinary cards have no shadow.
- `rf-shell` gives the faint grid background (LoginScreen). The workspace pages use it too (no mockup).

## Departures found in code

- Glow: in [app/globals.css](../../app/globals.css) only `rf-button-critical` glows. `rf-button-primary`, `rf-input` and the dialogs have none. (The selected agent card of SessionCreatorScreen has no counterpart: agents are removed.) The other glows are written inline on the project tab and the sign-in panel; the [feedback widget](../../components/feedback-widget.tsx) has a plain shadow (no mockup).
- The sub-nav glow ([project-sub-nav.tsx](../../components/project-sub-nav.tsx)), the login shadow ([login page](<../../app/(auth)/login/page.tsx>), pink) and the [terminal theme](../../app/components/claude-auth-terminal.tsx) hard-code colours.
- The mockups use `lucide` icons; the app has none.
