# Core MCP image. Node 24 is also used by CI.
ARG NODE_VERSION=24
FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json tsconfig.tests.json vitest.config.ts ./
COPY packages/ ./packages/
RUN npm ci && npm run build

FROM build AS validation
COPY config/AMP_API_Spec.json ./config/
COPY scripts/ ./scripts/
COPY .github/workflows/ ./.github/workflows/
COPY docs/MCP_TOOLS_REFERENCE.md docs/AMP_API_COVERAGE.md ./docs/
# Keep the bot helpers in their CommonJS package scope during offline validation.
COPY mineflayer-bot/package.json mineflayer-bot/*.js mineflayer-bot/*.cjs ./mineflayer-bot/
COPY mineflayer-bot/lib/ ./mineflayer-bot/lib/
RUN npm run verify:offline

FROM build AS builder
# The runtime needs only each workspace's package.json and dist/ (node_modules/@amp-manager/*
# are symlinks into packages/), so sources, tests and compiler config are dropped here.
# The Tasks extension declares the requester SDK as an optional peer. The
# server imports only its core schemas. Leave the client and test tools out.
RUN npm prune --omit=dev --omit=optional \
 && rm -rf packages/*/src packages/*/test packages/*/tsconfig.json \
           packages/adapters/*/src packages/adapters/*/test packages/adapters/*/tsconfig.json

FROM node:${NODE_VERSION}-alpine AS runtime
LABEL org.opencontainers.image.source="https://github.com/ryan-haver/amp-manager" \
      org.opencontainers.image.title="AMP Manager" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production AMP_STATE_DIR=/data
COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages ./packages
COPY --chown=node:node config/*.example.json config/AMP_API_Spec.json ./config/
COPY --chown=node:node scripts/ ./scripts/
RUN mkdir -p /data /workspace && chown node:node /data /workspace
USER node
# CI checks both MCP discovery and legacy initialization over stdio.
HEALTHCHECK NONE
CMD ["node", "packages/mcp-server/dist/index.js"]

# Optional Mineflayer image; independent dependencies are installed explicitly.
FROM runtime AS with-bots
COPY --chown=node:node mineflayer-bot/ ./mineflayer-bot/
RUN npm ci --omit=dev --prefix mineflayer-bot && node -e "require('./mineflayer-bot/node_modules/mineflayer'); require('./mineflayer-bot/node_modules/minecraft-protocol-forge/src/client/autoVersionForge')"

FROM runtime AS final
