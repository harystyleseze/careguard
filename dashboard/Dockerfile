# Multi-stage Dockerfile for the CareGuard dashboard (Next.js 16, app router).
# Uses Next.js standalone output so the runtime image is small and self-contained.

# ---------- deps ----------
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS deps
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
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY dashboard/ ./
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ---------- runner ----------
FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Node must not be PID 1: tini forwards SIGTERM to it (so graceful shutdown runs)
# and reaps orphaned child processes.
RUN apk add --no-cache tini
RUN addgroup -S -g 1001 nodejs \
 && adduser -S -u 1001 -G nodejs nextjs

# Standalone build outputs a self-contained server.js
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# OCI annotations. Declared last so changing values never invalidates the layers above.
# No workflow builds this image yet; pass the build args to `docker build` by hand.
ARG VERSION=dev
ARG REVISION=""
ARG CREATED=""
LABEL org.opencontainers.image.title="CareGuard Dashboard" \
      org.opencontainers.image.source="https://github.com/harystyleseze/careguard" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"

USER nextjs
EXPOSE 3000
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:3000/ || exit 1
CMD ["node", "server.js"]
