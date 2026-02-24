FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends git util-linux passwd ca-certificates python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

ENV NODE_ENV=production
ENV RF_DB_PATH=/srv/recursive-factory/data/recursive-factory.sqlite
ENV RF_RUNTIME_DATA_ROOT=/srv/recursive-factory/data
ENV RF_SOURCE_CODE_ROOT=/srv/recursive-factory/code
ENV RF_USER_HOME_ROOT=/srv/recursive-factory/homes
ENV RF_STRICT_PROJECT_USERS=1
ENV RF_APP_USER=root

RUN chmod +x /app/scripts/container-entrypoint.sh /app/scripts/bootstrap-project-users.mjs /app/scripts/run-data-upgrades.mjs

EXPOSE 3000

ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]
CMD ["npm", "run", "start"]
