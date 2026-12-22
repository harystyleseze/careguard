# Multi-stage Dockerfile for the CareGuard unified server (Node.js 22).
# Compiles TypeScript via tsconfig.build.json and ships only compiled output,
# production dependencies (excluding tsx), and an unprivileged runtime user.

# ---------- deps ----------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

# ---------- builder ----------
FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json tsconfig.build.json server.ts ./
COPY agent/ ./agent/
COPY shared/ ./shared/
COPY services/ ./services/
COPY scripts/ ./scripts/
COPY types/ ./types/
RUN npm run build

# ---------- prod-deps ----------
FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --legacy-peer-deps \
 && rm -rf node_modules/tsx node_modules/.bin/tsx node_modules/esbuild node_modules/.bin/esbuild node_modules/@esbuild \
 && npm cache clean --force

# ---------- runner ----------
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    DATA_DIR=/app/data \
    PORT=3004

# Mirror dashboard/Dockerfile non-root pattern (UID/GID 1001) and pre-create
# /app/data with runtime-user ownership so mounted data/ volumes stay writable.
RUN addgroup -S -g 1001 nodejs \
 && adduser -S -u 1001 -G nodejs careguard \
 && mkdir -p /app/data \
 && chown careguard:nodejs /app/data

COPY --from=prod-deps --chown=careguard:nodejs /app/node_modules ./node_modules
COPY --from=builder --chown=careguard:nodejs /app/dist ./dist
COPY --from=builder --chown=careguard:nodejs /app/services/bill-audit-api/duplicates-allowlist.json ./dist/services/bill-audit-api/duplicates-allowlist.json
COPY --from=builder --chown=careguard:nodejs /app/services/bill-audit-api/audit_thresholds.json ./dist/services/bill-audit-api/audit_thresholds.json
COPY --chown=careguard:nodejs package.json ./

USER careguard
EXPOSE 3004
# Verify HTTP server health; compose overrides with its own healthcheck block.
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=6 \
  CMD node -e "require('node:http').get('http://127.0.0.1:' + (process.env.PORT || 3004) + '/health', (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"
CMD ["node", "dist/server.js"]
