# build environment
FROM --platform=$BUILDPLATFORM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS build-stage
RUN mkdir /app && chown -R node:node /app
WORKDIR /app
RUN apk add --no-cache python3 make g++ 'libcrypto3>=3.5.9-r1' 'libssl3>=3.5.9-r1' 'zlib>=1.4-r0'
USER node
COPY --link --chown=1000:1000 package*.json .npmrc ./
COPY --link --chown=1000:1000 packages packages
RUN SKIP_BUILD=true npm ci
COPY --link --chown=1000:1000 . .

ARG VERSION

RUN npm run build

# dependency environment
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS dependency-stage
RUN mkdir /app && chown -R node:node /app
WORKDIR /app
RUN apk add --no-cache python3 make g++ 'libcrypto3>=3.5.9-r1' 'libssl3>=3.5.9-r1' 'zlib>=1.4-r0'
USER node
COPY --link --chown=1000:1000 package*.json .npmrc ./
COPY --link --chown=1000:1000 packages packages
RUN SKIP_BUILD=true npm ci
RUN npm prune --omit=dev

# production environment
FROM node:26.14.0-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb AS production-stage
ENV NODE_ENV=production
RUN mkdir /app && chown -R node:node /app
WORKDIR /app
# Require the Alpine security fixes even when the pinned Node base predates them.
RUN apk add --no-cache tini 'libcrypto3>=3.5.9-r1' 'libssl3>=3.5.9-r1' 'zlib>=1.4-r0'

USER node
COPY --link --chown=1000:1000 server.js cache.js poster-proxy.js request-abort.js ./
COPY --link --chown=1000:1000 config config
COPY --link --chown=1000:1000 packages packages
COPY --link --chown=1000:1000 --from=dependency-stage /app/node_modules node_modules
COPY --link --chown=1000:1000 --from=build-stage /app/packages/syncloungeserver/dist packages/syncloungeserver/dist
COPY --link --chown=1000:1000 --from=build-stage /app/dist dist

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD wget --quiet --output-document=- "http://127.0.0.1:${PORT:-8088}/health" >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["/app/server.js"]
