# syntax=docker/dockerfile:1
# Build from the repository root: docker build -f apps/api/Dockerfile .
# (the workspace's lockfile and packages/shared live there). docker-compose.yml does this.

# Debian, not Alpine: @node-rs/argon2 and @libsql/client ship glibc binaries
FROM node:22-bookworm-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable

# Install and compile with the dev dependencies
FROM base AS build
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter @codehired/api...
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @codehired/api build \
  # production dependencies only, with the workspace package copied in
  && pnpm --filter @codehired/api --prod deploy --legacy /out \
  && cp -r apps/api/dist /out/dist \
  # ONNX Runtime (#233) ships its library for every system; this image only runs on Linux
  && rm -rf /out/node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/darwin \
    /out/node_modules/.pnpm/onnxruntime-node@*/node_modules/onnxruntime-node/bin/napi-v6/win32

# Slim runtime: compiled code and production dependencies, no pnpm, no source
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3000 DATABASE_URL=file:/data/codehired.db
WORKDIR /app
COPY --from=build /out ./
# The database file lives on a volume owned by the unprivileged `node` user
RUN mkdir /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server.js"]
