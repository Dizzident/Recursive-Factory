# Recursive Factory

Recursive Factory is a Next.js App Router application implementing the Mowgli export spec in `SPEC.md`.

## Stack

- Next.js 16 + TypeScript
- Tailwind CSS
- In-memory typed mock data model for rapid spec iteration
- Vitest for minimal behavioral tests

## Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Available Scripts

```bash
npm run dev
npm run build
npm run start
npm run typecheck
npm test
```

## Demo Login

Login is mocked with GitHub-style email auth.
Use one of these accounts on `/login`:

- `admin@recursive.factory`
- `power@recursive.factory`
- `dev@recursive.factory`

New emails auto-onboard as `standard` users.

## Implemented Scope

- Auth/login flow with session cookie and role-based route guards
- Dashboard, projects list/create, and project overview
- Session creator and session runner (refinement, approval, execution, completed/failed)
- Investigation mode with query, scope, results, and markdown export
- Improvement pipeline queue with filtering and task actions
- Agent management with create/edit/version/test workflow
- Admin dashboard with user management and system settings
- Project detail areas: sessions filters, repositories detail, documentation wiki

## Notes

- All data is currently in-memory (`/home/josh/Recursive-Factory/lib/mock-db.ts`).
- Route groups use `/home/josh/Recursive-Factory/app/(workspace)` and `/home/josh/Recursive-Factory/app/(auth)`.
- `IMPLEMENTATION_PLAN.md` tracks spec checklist completion.
