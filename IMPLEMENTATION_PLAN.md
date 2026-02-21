# Recursive Factory Implementation Plan

## User Context
- Source of truth is `SPEC.md`.
- Repository currently contains only documentation (`SPEC.md`, `README.md`, `AGENTS.md`) and no pre-existing application code.
- No design mockup `.tsx` files are present in this export, so UI implementation will follow the screen behavior and content hierarchy defined in `SPEC.md`.
- User requested direct implementation from spec without additional discovery questions.

## Technical Stack Summary
- Framework: Next.js (App Router) + TypeScript
- Styling: Tailwind CSS
- State/data for initial implementation: in-memory/mock data layer with typed domain models matching the spec
- Auth for initial implementation: mocked OAuth/session model (GitHub provider semantics), structured so real OAuth can be integrated later
- Access control: route-level role checks and project-scope membership checks in app-layer guards
- Real-time/session logs in initial implementation: simulated streaming logs in UI

## File Structure Plan
- `app/`
- `app/(auth)/login/page.tsx`
- `app/(app)/layout.tsx`
- `app/(app)/dashboard/page.tsx`
- `app/(app)/projects/page.tsx`
- `app/(app)/projects/[projectId]/page.tsx`
- `app/(app)/projects/[projectId]/sessions/page.tsx`
- `app/(app)/projects/[projectId]/sessions/[sessionId]/page.tsx`
- `app/(app)/projects/[projectId]/repositories/page.tsx`
- `app/(app)/projects/[projectId]/repositories/[repoId]/page.tsx`
- `app/(app)/projects/[projectId]/docs/page.tsx`
- `app/(app)/investigations/page.tsx`
- `app/(app)/agents/page.tsx`
- `app/(app)/improvement-pipeline/page.tsx`
- `app/(app)/admin/page.tsx`
- `app/globals.css`
- `components/` (layout, nav, cards, modals, tables, status badges)
- `lib/types.ts`
- `lib/mock-db.ts`
- `lib/auth.ts`
- `lib/access-control.ts`
- `lib/session-sim.ts`

## Implementation Tasks (By User Journey)

### 1) Administrator Setup and User Management
- [x] Implement mocked OAuth login screen and post-login routing
- [x] Implement global route guard for unauthenticated access
- [x] Implement role-based route restrictions for `/admin`, `/agents`, `/improvement-pipeline`
- [x] Implement admin dashboard with user management tab
- [x] Implement invite user modal with email validation and role selection
- [x] Implement edit user role modal and deactivate action
- [x] Implement system settings tab and save feedback states
- [x] Implement automatic onboarding logic for first-time OAuth users (default `standard` role)

### 2) Project Initialization and GitHub Integration
- [x] Implement projects list view with status/activity/repository link
- [x] Implement create project modal with required field validation
- [x] Implement GitHub org/account selector and permission checkbox requirement
- [x] Implement create project flow that initializes parent repository metadata
- [x] Implement redirect to new project overview on success

### 3) Autonomous Development Session
- [x] Implement project overview screen with stats/actions/recent lists
- [x] Implement session creator with agent selection, prompt, context linking
- [x] Implement session runner refinement mode (chat back-and-forth)
- [x] Implement plan approval panel (approve/reject)
- [x] Implement execution mode with streaming terminal-style logs
- [x] Implement completed/failed states with banners and next actions
- [x] Implement role-gated “View Full Log” action

### 4) Post-Session Reflection and Improvement
- [ ] Implement session-end hook in app logic (on completed/failed transition)
- [ ] Persist reflection output on session records
- [ ] Generate improvement tasks from reflection data
- [ ] Implement improvement queue with filters and detail view
- [ ] Implement approve/reject/manual deployment actions and status transitions

### 5) Investigation and Deep Dive
- [ ] Implement investigation query UI with scope selector
- [ ] Implement streamed results view with syntax-highlighted snippets
- [ ] Implement export report as markdown
- [ ] Implement close/reset workflow

### 6) Agent Management (Power User)
- [ ] Implement agents list/details split view
- [ ] Implement create agent modal (v1.0.0 initialization)
- [ ] Implement editable prompt/tools fields and draft state
- [ ] Implement save version note modal and version history updates
- [ ] Implement run test suite simulation with success/failure feedback

### 7) Project Detail Areas
- [ ] Implement project sessions list with status/agent filters
- [ ] Implement repositories list and repository detail tabs
- [ ] Implement session touchpoint linkage in repository sessions tab
- [ ] Implement documentation wiki read-only split view
- [ ] Implement markdown rendering and breadcrumb path navigation

### 8) Shared UX and Quality
- [x] Build main navigation, project sub-navigation, profile menu, and global footer
- [ ] Implement status badges, toasts, empty states, loading states, and error states
- [ ] Ensure desktop/mobile responsive behavior for core screens
- [ ] Add minimal tests for access control and key journey transitions
- [ ] Add basic seed data and utilities for deterministic demo behavior
