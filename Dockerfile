# syntax=docker/dockerfile:1

# The dependencies are pure JavaScript, so they are installed once on the build
# machine's platform and copied into every target platform's image.
FROM --platform=$BUILDPLATFORM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:24-alpine
# The package managers are not needed at runtime; tzdata makes TZ=Region/City work.
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg \
 && apk add --no-cache tzdata

LABEL org.opencontainers.image.title="Blocky Dash" \
      org.opencontainers.image.description="Lightweight dashboard for the Blocky DNS proxy"

ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY public ./public

USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/index.js"]
