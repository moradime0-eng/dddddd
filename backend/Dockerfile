# syntax=docker/dockerfile:1

###############################################################################
# NikPal API — Node/Express + TypeScript
#
# Build context is this directory:
#   docker build -t nikpal-api:local backend
#
# Stage 1 installs the full dependency tree (dev deps included) so `tsc` can
# compile, stage 2 re-installs production-only dependencies so no compiler,
# type definitions or test tooling ships to production.
#
# Configuration is injected at runtime only — never through build args.
# Every sensitive variable has a `_FILE` variant (see .env.example), so a
# Swarm stack can mount secrets at /run/secrets/<name> and set
# `JWT_ACCESS_SECRET_FILE=...` without the value ever appearing in the image
# or in `docker inspect` output.
###############################################################################

# ------------------------------- build stage --------------------------------
FROM node:24-alpine AS build

WORKDIR /app

# Install dependencies first so this layer stays cached across code-only changes.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# Copy sources and compile TypeScript to dist/.
COPY tsconfig.json ./
COPY src ./src
RUN npm run build


# ------------------------------ runtime stage -------------------------------
FROM node:24-alpine AS runtime

# tini reaps zombies and forwards SIGTERM to node so in-flight requests finish
# and the process exits cleanly on `docker stop` / Swarm rolling updates.
RUN apk add --no-cache tini

ENV NODE_ENV=production \
    PORT=3000 \
    LOGGING_DIRECTORY=logs \
    STORAGE_LOCAL_ROOT_DIR=uploads

WORKDIR /app

# Production dependency tree only. argon2 resolves its own linux-x64 prebuild
# (glibc or musl) at install time, so no toolchain is required here.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

COPY --from=build /app/dist ./dist

# `logs` (winston-daily-rotate-file) and `uploads` (local storage provider) are
# both resolved relative to cwd at startup. Create them up front and hand them
# to the unprivileged user so a read-only or non-root container can still write.
RUN mkdir -p /app/logs /app/uploads \
    && chown -R node:node /app/logs /app/uploads

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD wget --quiet --spider "http://127.0.0.1:${PORT:-3000}/health" || exit 1

ENTRYPOINT ["/sbin/tini", "--"]

# The server only starts listening after connectDatabase() resolves, so the
# start-period above covers Mongo connection time.
#
# NOTE: `npm run migrate:settlement-reconciliation` re-runs `tsc` and therefore
# needs devDependencies. In this image run the compiled artifact directly:
#   node dist/migrations/20260824-settlement-reconciliation.js
CMD ["node", "dist/index.js"]