FROM node:22-alpine AS base
WORKDIR /app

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
CMD ["node", "--import", "tsx", "server.ts"]
