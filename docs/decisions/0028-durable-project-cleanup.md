# 0028. A deleted project's server artifacts are removed by a recorded, retryable cleanup

- Status: accepted
- Date: 2026-12-23

## Context

Deleting a project removed its records but left its conversation rows, Linux user, home folder (with its Claude login) and code folder, which a person had to remove by hand. A step that needs the host or a busy process can fail, and by then the project's records are gone.

## Decision

- The transaction that deletes the records also writes what is left to remove. Each step is idempotent; a pending cleanup is retried at boot and every 10 minutes.
- The home and the database rows, user and group always go. The code folder goes only when "Delete repositories" is checked; a kept one is closed to root and its project id stays reserved.
- Starting or resuming a conversation is refused for a project that no longer exists, checked with nothing awaited before the request to the host.
- Root does no recursive delete: a process of the recorded project user empties a folder (builds on 0022), root removes the empty folder or a link. The user is removed last, so no other project can get its uid while folders are still being removed.
- Every background job names its project, and cleanup waits for that project's jobs.

## Consequences

- A deletion can report "pending"; the logs of `project-cleanup` say which step failed.
- A kept code folder is reached on the server by the operator only, and a new project with the same name gets a suffixed id.
- What the checks cannot close is in `../security/threat-model.md`.
