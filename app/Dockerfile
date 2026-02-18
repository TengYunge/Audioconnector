ARG NODE_VERSION=16

FROM node:${NODE_VERSION} AS builder
WORKDIR /buildarea/

COPY ["./app/package.json","./app/package-lock.json","./app/tsconfig.json","/buildarea/app/"]
RUN npm ci --prefix app

COPY "./app/src" "/buildarea/app/src/"
COPY "./app/audiohook" "/buildarea/app/audiohook/"

# ★ npxで最新版tscを取らず、app依存のローカルtscを使う
RUN /buildarea/app/node_modules/.bin/tsc --project /buildarea/app/tsconfig.json --pretty

RUN npm prune --production --prefix app

FROM node:${NODE_VERSION}-slim AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV LOG_ROOT_DIR=/tmp/
ENV SERVERPORT=8080
ENV SERVERHOST=0.0.0.0
EXPOSE $SERVERPORT

COPY --from=builder "/buildarea/app/node_modules/" "/app/node_modules"
COPY --from=builder "/buildarea/app/dist" "/app/dist"

USER node
ENTRYPOINT ["node", "/app/dist/src/index.js"]
