# Cloud Run image for the Altered station portal service (plain Node, no build step).
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && rm -rf /var/lib/apt/lists/* \
  && addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 portal
COPY --from=deps --chown=portal:nodejs /app/node_modules ./node_modules
COPY --chown=portal:nodejs package.json ./
COPY --chown=portal:nodejs src ./src
USER portal
EXPOSE 3000
CMD ["node", "src/index.js"]
