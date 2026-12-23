# 0027. Publish the app's port on loopback by default

- Status: accepted
- Date: 2026-12-23

## Context

`docker-compose.yml` published the app's port without a bind address, so it listened on every host interface, while seeded accounts have known passwords (`../security/threat-model.md`, gap 3).

## Decision

- The port is published on `127.0.0.1` by default. `RF_HOST_BIND` in `.env` is the operator's way to publish it on another address.
- The container report flags every entry it reads under `ports:` that does not read as `127.0.0.1` or `[::1]`. A variable with such a loopback default is noted, not flagged (a weakening of that check).
- Approved by the project owner in chat on 2026-12-23 at about 10:50 UTC (relayed by the operator; decision dec-c5f38eb0690d). The weakening of the check was also accepted on 2026-12-23 by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22.

## Consequences

- From the next web deploy, the app is reachable only from the server unless a proxy there forwards to it or `RF_HOST_BIND` is set.
- The report does not read `.env`, so it cannot show that the port was opened there (`../security/threat-model.md`, gap 48).
