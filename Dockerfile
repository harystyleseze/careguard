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

# OCI annotations. Declared last so changing values never invalidates the layers above.
# docker.yml passes the build args; its metadata-action labels override these in CI.
ARG VERSION=dev
ARG REVISION=""
ARG CREATED=""
LABEL org.opencontainers.image.title="CareGuard" \
      org.opencontainers.image.source="https://github.com/harystyleseze/careguard" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.created="${CREATED}"

EXPOSE 3004
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--import", "tsx", "server.ts"]
