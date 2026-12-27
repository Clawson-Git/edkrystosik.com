# Build stage
FROM node:22-alpine AS build

RUN corepack enable && corepack prepare pnpm@10.4.1 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .
RUN pnpm build

# Production stage
FROM node:22-alpine

RUN corepack enable && corepack prepare pnpm@10.4.1 --activate

WORKDIR /app

COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod

COPY server.js .
COPY content ./content
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server ./dist-server

COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

# su-exec: used once at start to drop from root to the "node" user.
RUN apk add --no-cache su-exec \
  && chmod 755 /usr/local/bin/docker-entrypoint.sh \
  && mkdir -p /data \
  && chown node:node /data

ENV NODE_ENV=production
ENV PORT=3001
ENV DATA_DIR=/data

EXPOSE 3001

# Starts as root only to hand the mounted /data volume to "node", then runs
# the server as "node" (see docker-entrypoint.sh).
ENTRYPOINT ["docker-entrypoint.sh"]
# The site machine has 256 MB. These limits keep the server near 150 MB under load.
CMD ["node", "--max-old-space-size=128", "--max-semi-space-size=1", "server.js"]
