# ---- Stage 1: build frontend + backend ------------------------------------
# `node:26-slim` (glibc) is used because better-sqlite3 ships glibc prebuilds;
# alpine/musl would force a node-gyp compile at build time.
# The current 26.x image must satisfy package.json's Node >=26.13.1 requirement.
# Frontend and backend bundles are architecture-independent JS/HTML/CSS, so
# building on the host avoids running Vite and tsc under emulation.
FROM --platform=$BUILDPLATFORM node:26-slim AS build
WORKDIR /app

# Install workspace dependencies first for layer caching.
# npm 12 (upgraded from the npm 11 bundled with node:26) gates dependency install
# scripts by default; the "allowScripts" policy in package.json explicitly
# denies them, so better-sqlite3 v13 uses the N-API prebuilds shipped in its
# tarball instead of compiling from source. This stage needs no python or
# build tools. `npm ci` installs strictly from the lockfile.
COPY package.json package-lock.json* ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm install -g npm@12 && npm ci

# Copy shared source before building the frontend, which imports its contracts.
COPY server ./server
# Build the frontend into web/dist.
COPY web ./web
RUN npm run build --workspace @h-tosho/web

# Build the backend into server/dist.
RUN npm run build --workspace @h-tosho/server

# ---- Stage 2: server production dependencies --------------------------------
# Install only @h-tosho/server's production dependencies on the target platform
# so native packages and runtime-manifest.json match the runtime architecture.
FROM node:26-slim AS deps
WORKDIR /app

COPY package.json package-lock.json* ./
COPY server/package.json ./server/
COPY web/package.json ./web/
RUN npm install -g npm@12 && npm ci --omit=dev --ignore-scripts --workspace @h-tosho/server

COPY Dockerfile ./
COPY scripts/update-bundle.mjs ./scripts/update-bundle.mjs
RUN node scripts/update-bundle.mjs --write-runtime-manifest /app/runtime-manifest.json --in-docker

# ---- Stage 3: runtime -------------------------------------------------------
FROM node:26-slim
WORKDIR /app
ENV NODE_ENV=production
ENV HTOSHO_DATA_DIR=/data
ENV HTOSHO_IN_DOCKER=1

# curl is used by the nHentai tag-autocomplete provider, whose endpoint answers
# curl but not Node's fetch client. ca-certificates provides the system trust
# store curl verifies against (node:slim ships none at its path).
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# npm workspaces hoist the server's runtime dependencies to the root node_modules.
COPY package.json ./
COPY server/package.json ./server/
COPY --from=deps /app/runtime-manifest.json ./runtime-manifest.json
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/web/dist ./web/dist

VOLUME ["/data"]
EXPOSE 8787

CMD ["node", "server/dist/bootstrap.js"]
