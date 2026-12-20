FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
WORKDIR /app

# Node must not be PID 1: tini forwards SIGTERM to it (so graceful shutdown runs)
# and reaps orphaned child processes.
RUN apk add --no-cache tini

# Install dependencies
COPY package*.json ./
RUN npm ci --legacy-peer-deps

# Copy source
COPY . .

# Default the runtime to production, matching dashboard/Dockerfile. The dev
# override (docker-compose.override.yml) still sets NODE_ENV=development
# explicitly for the server and dashboard services.
ENV NODE_ENV=production

EXPOSE 3004
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--import", "tsx", "server.ts"]
