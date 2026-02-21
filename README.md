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

Login uses internal OAuth-style credential validation (no third-party auth providers).
Use one of these seeded accounts on `/login`:

- `admin / admin` (admin role)
- `power / power` (power_user role)
- `dev / dev` (standard role)

`admin/admin` is seeded by default.

## Internal OAuth 2.0 Flow

The app now exposes a complete internal OAuth 2.0 Authorization Code flow with PKCE and refresh token support.

- `GET /api/oauth/authorize`
- `POST /api/oauth/token`
- `POST /api/oauth/introspect`
- `GET /api/oauth/userinfo`

Behavior:

- No third-party identity providers are used for authentication.
- Authorization redirects unauthenticated users to `/login`, then resumes the original authorize request.
- Access tokens are bearer tokens with expiration.
- Refresh tokens are rotated (single-use).

## Implemented Scope

- Internal auth/login flow with session cookie and role-based route guards
- Dashboard, projects list/create, and project overview
- Session creator and session runner (refinement, approval, execution, completed/failed)
- Investigation mode with query, scope, results, and markdown export
- Improvement pipeline queue with filtering and task actions
- Agent management with create/edit/version/test workflow
- Admin dashboard with user management and system settings
- Project detail areas: sessions filters, repositories detail, documentation wiki
- Internal OAuth 2.0 endpoints for repository/client integrations

## Notes

- All data is currently in-memory (`/home/josh/Recursive-Factory/lib/mock-db.ts`).
- Route groups use `/home/josh/Recursive-Factory/app/(workspace)` and `/home/josh/Recursive-Factory/app/(auth)`.
- `IMPLEMENTATION_PLAN.md` tracks spec checklist completion.
