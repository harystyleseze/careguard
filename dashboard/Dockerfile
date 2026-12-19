# Multi-stage Dockerfile for the CareGuard dashboard (Next.js 16, app router).
# Uses Next.js standalone output so the runtime image is small and self-contained.

# ---------- deps ----------
FROM node:22-alpine AS deps
WORKDIR /app
COPY dashboard/package.json dashboard/package-lock.json* ./
# --legacy-peer-deps is kept explicit because .npmrc is not copied into this
# image layer. Both the repo root .npmrc and dashboard/.npmrc set
# legacy-peer-deps=true globally, so local installs and CI use the same flag.
#
# Why it was needed: @sentry/nextjs 8.x declared peerDependencies
# next "^13.2.0 || ^14.0 || ^15.0.0-rc.0", which conflicted with Next 16
# (npm ERESOLVE). @sentry/nextjs is now 10.x and accepts Next ^16, so the
# current Next 16 / React 19 tree resolves without the flag. See issue #701.
#
# Re-check after dependency upgrades: in dashboard/ on npm 10+, run
#   npm install --package-lock-only --no-legacy-peer-deps
# Exit code 0 means the flag can be dropped from this line and both .npmrc
# files. Checked on npm 10.9.9: exits 0, so plan to remove it on the next
# Next.js / React / Sentry upgrade.
RUN npm ci --legacy-peer-deps

# ---------- builder ----------
FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY dashboard/ ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ---------- runner ----------
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
RUN addgroup -S -g 1001 nodejs \
 && adduser -S -u 1001 -G nodejs nextjs

# Standalone build outputs a self-contained server.js
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/ || exit 1
CMD ["node", "server.js"]
