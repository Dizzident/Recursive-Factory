FROM node:24-trixie-slim

WORKDIR /app

ARG CLAUDE_NPM_PACKAGE=@anthropic-ai/claude-code

RUN apt-get update \
  && apt-get install -y --no-install-recommends git util-linux passwd ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# The only user whose git is given a GitHub key (docs/decisions/0010). Outside the project uid range.
RUN groupadd -g 19000 rf-git \
  && useradd -u 19000 -g 19000 -M -d /srv/recursive-factory/git-mirrors/home -s /usr/sbin/nologin rf-git

COPY package.json package-lock.json ./
RUN npm ci
RUN npm install -g "${CLAUDE_NPM_PACKAGE}@latest" && claude --version

COPY . .
RUN npm run build
RUN npm run build:agent-host

ENV NODE_ENV=production
ENV RF_DB_PATH=/srv/recursive-factory/data/recursive-factory.sqlite
ENV RF_RUNTIME_DATA_ROOT=/srv/recursive-factory/data
ENV RF_SOURCE_CODE_ROOT=/srv/recursive-factory/code
ENV RF_USER_HOME_ROOT=/srv/recursive-factory/homes
ENV RF_LOG_DIR=/srv/recursive-factory/logs
ENV RF_LOG_LEVEL=info
ENV RF_LOG_RETENTION_DAYS=14
ENV RF_LOG_ENABLE_CONSOLE=1
ENV RF_LOG_ENABLE_FILE=1
ENV RF_STRICT_PROJECT_USERS=1
ENV RF_APP_USER=root
ENV RF_GIT_UID=19000
ENV RF_SCHEDULER_TIMEZONE=UTC
ENV RF_SCHEDULER_ENABLED=1
ENV RF_CLAUDE_AUTO_UPDATE_ENABLED=1
ENV RF_CLAUDE_NPM_PACKAGE=@anthropic-ai/claude-code

RUN chmod +x /app/scripts/container-entrypoint.sh /app/scripts/bootstrap-project-users.mjs /app/scripts/run-data-upgrades.mjs

EXPOSE 3000

ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]
CMD ["npm", "run", "start"]
