# 0021 File work in project folders runs as the project's user

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** The app runs as root and read, wrote and changed the owner of files in project homes and checkouts. A project user controls those folders and can plant a link at a file or at any folder above it. Checking with `lstat` first can be raced, and `O_NOFOLLOW` covers only the last part of a path; Node has no way to open relative to a folder handle.

**Decision.** Such work runs in a short-lived Node process with the project's uid and gid, running a fixed inline script (`lib/project-files.ts`). Paths are arguments and content is stdin. It offers a bounded read of a regular file, atomic and create-only writes, directory creation, a rename and a removal bounded to a folder, and a stat. Root without a project uid fails. As an exception to building a project process's environment with `withProjectEnv`, the helper deliberately starts with only `PATH`. The module imports nothing from `lib/project-user-runtime.ts`, which uses it, so callers pass the identity. The command allowlist is unchanged.

**Consequences.** A link reaches only what the project could reach itself. Each operation costs a process; cheap `lstat` checks skip it where there is nothing to do. The home root must let project users pass through. An export destination must be writable by the project's user. Only the paths that call the helper are protected; the others are listed in threat-model gap 23.
